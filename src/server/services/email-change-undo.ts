/**
 * What the old mailbox can do about an email change, before and after the new
 * one confirmed it: the one owner of "email_change_undo". One link does both.
 * While the change is pending it stops it. For `UNDO_DAYS` after the confirm it
 * brings the old address back, which counts as proven, since the link went
 * there. Either way every session ends and the page leads to a password reset.
 * An undo also deletes the access tokens, as the reset does.
 *
 * - One row per confirmed change, so a second change does not take away the way
 *   back from the first. An undo removes its own row and every later one: the
 *   older mailbox outranks the newer, and the address that was dropped cannot
 *   undo the undo.
 * - A password write leaves the rows alone: whoever changed the address may
 *   have changed the password too.
 * - While a row lives, its address is held (`isHeldForUndo`): nobody else can
 *   sign up with it or change to it, which would block the way back. Only an
 *   address the account had proven, or anyone could keep a stranger's from them
 *   by signing up with it and changing away.
 * - Guest data that moved to the account with the new address stays there.
 * - Keys, the stored password and two-factor are never touched, so an account
 *   with protection on is as sealed after an undo as before: a new password
 *   still needs the recovery key.
 */
import { isProtected } from "@retrospend/api-contract/protection-state";
import { db } from "~/server/db";
import { emailSubject } from "~/server/email-copy";
import { getEmailChangeUndoneAlertTemplate } from "~/server/email-templates";
import { hashToken } from "~/server/lib/tokens";
import { sendNotice } from "~/server/services/protection-keys/shared";
import type { Prisma } from "~prisma";
import { deleteAllAccessTokens } from "./api-v1/token.service";
import { deleteUserResetTokens, lockUserRow } from "./auth/reset-tokens";
import {
	clearPendingEmailChange,
	deadStopLink,
	NO_PENDING_CHANGE,
	stopHashOf,
	stoppedBy,
} from "./email-change-tokens";
import {
	endAllSessions,
	endSessions,
	lockCredential,
} from "./protection-keys/password-writes";

export const UNDO_DAYS = 7;

/**
 * Whether the address belongs to a change that can still be undone, of anyone
 * but `userId`. Asked wherever an account takes an address.
 */
export async function isHeldForUndo(
	email: string,
	userId?: string,
): Promise<boolean> {
	const row = await db.emailChangeUndo.findFirst({
		where: {
			previousEmail: email,
			held: true,
			expiresAt: { gt: new Date() },
			...(userId === undefined ? {} : { userId: { not: userId } }),
		},
		select: { userId: true },
	});
	return row !== null;
}

/**
 * Keeps the way back from `previousEmail`, in the transaction that writes the
 * new address. A change to an address that is itself held for this user is an
 * undo by another road, so it ends that row and every later one instead.
 */
export async function keepWayBack(
	tx: Prisma.TransactionClient,
	change: {
		userId: string;
		previousEmail: string;
		/** Whether the account had proven it. */
		wasVerified: boolean;
		newEmail: string;
		stored: string;
	},
): Promise<void> {
	const { userId, previousEmail, newEmail } = change;
	const now = new Date();
	const back = await tx.emailChangeUndo.findFirst({
		where: { userId, previousEmail: newEmail, expiresAt: { gt: now } },
		orderBy: { createdAt: "asc" },
	});
	if (back) {
		await dropFrom(tx, userId, back.createdAt);
		return;
	}
	await tx.emailChangeUndo.create({
		data: {
			tokenHash: stopHashOf(change.stored),
			userId,
			previousEmail,
			held: change.wasVerified,
			createdAt: now,
			expiresAt: new Date(now.getTime() + UNDO_DAYS * 24 * 60 * 60_000),
		},
	});
}

const dropFrom = (
	tx: Prisma.TransactionClient,
	userId: string,
	createdAt: Date,
) =>
	tx.emailChangeUndo.deleteMany({
		where: { userId, createdAt: { gte: createdAt } },
	});

export interface OldMailboxResult {
	/** `stopped`: it never changed. `undone`: it changed, and is back. */
	outcome: "stopped" | "undone";
	email: string;
	/** A new password needs the recovery key. */
	needsRecoveryKey: boolean;
}

/** Follows the old mailbox's link. Throws `deadStopLink` when it opens nothing. */
export async function followOldMailboxLink(
	token: string,
): Promise<OldMailboxResult> {
	// No expiry check: the old mailbox can stop a change for as long as it is
	// pending.
	const user = await db.user.findFirst({
		where: stoppedBy(token),
		select: {
			id: true,
			email: true,
			pendingEmailToken: true,
			protectionState: true,
		},
	});
	if (user) {
		// Unless it was confirmed since the read: then it is undone below.
		const { count } = await db.user.updateMany({
			where: { id: user.id, pendingEmailToken: user.pendingEmailToken },
			data: NO_PENDING_CHANGE,
		});
		if (count === 1) {
			// Whoever started the change may have the password.
			await endAllSessions(db, user.id);
			return {
				outcome: "stopped",
				email: user.email,
				needsRecoveryKey: isProtected(user.protectionState),
			};
		}
	}
	return undoConfirmedChange(token);
}

async function undoConfirmedChange(token: string): Promise<OldMailboxResult> {
	const tokenHash = hashToken(token);
	const row = await db.emailChangeUndo.findUnique({ where: { tokenHash } });
	if (!row) throw deadStopLink();
	const { userId, previousEmail } = row;
	const { dropped, needsRecoveryKey } = await db.$transaction(async (tx) => {
		// The locks in the order every password write and a confirm take them.
		const credential = await lockCredential(tx, userId);
		const current = await lockUserRow(tx, userId);
		// Spends the link: used, replaced or expired meanwhile is a dead link.
		const spent = await tx.emailChangeUndo.deleteMany({
			where: { tokenHash, expiresAt: { gt: new Date() } },
		});
		if (spent.count !== 1 || current === null) throw deadStopLink();
		// "email" is unique: when another account has the address, however it got
		// it, this throws (CONFLICT to the page) and the link stays unspent.
		await tx.user.update({
			where: { id: userId },
			data: { email: previousEmail, emailVerified: true },
			select: { id: true },
		});
		await tx.account.updateMany({
			where: { userId, providerId: "credential", accountId: current },
			data: { accountId: previousEmail },
		});
		// Nothing mailed to the dropped address, or started from it, stays.
		await clearPendingEmailChange(tx, userId);
		await deleteUserResetTokens(tx, userId);
		await tx.verificationToken.deleteMany({ where: { identifier: current } });
		await dropFrom(tx, userId, row.createdAt);
		await endSessions(tx, userId, { endAll: true });
		await deleteAllAccessTokens(tx, userId);
		await tx.eventLog.create({
			data: {
				eventType: "EMAIL_CHANGE_REVERTED",
				userId,
				metadata: { reason: "undone_after_confirm" },
			},
		});
		return {
			dropped: current,
			needsRecoveryKey: isProtected(credential?.protectionState ?? null),
		};
	});
	await sendNotice(dropped, {
		subject: emailSubject.emailChangeUndone,
		body: () => getEmailChangeUndoneAlertTemplate(previousEmail),
		failure: "Could not send the email change undo notice",
	});
	return { outcome: "undone", email: previousEmail, needsRecoveryKey };
}
