import { TRPCError } from "@trpc/server";
import { env } from "~/env";
import {
	type BackgroundSettings,
	backgroundSettingsSchema,
	defaultBackgroundSettings,
} from "~/lib/background-settings";
import { db as globalDb } from "~/server/db";
import { emailSubject } from "~/server/email-copy";
import {
	getEmailChangeAlertTemplate,
	getEmailChangeVerificationTemplate,
} from "~/server/email-templates";
import { isEmailDeliveryEnabled } from "~/server/lib/email-delivery";
import { sendEmail } from "~/server/mailer";
import { spendPasswordTry } from "~/server/services/account-security.service";
import { refuseTypedText, verify } from "~/server/services/auth/credential";
import {
	deleteUserResetTokens,
	lockUserRow,
} from "~/server/services/auth/reset-tokens";
import {
	deadConfirmLink,
	NO_PENDING_CHANGE,
	newEmailChangeTokens,
} from "~/server/services/email-change-tokens";
import {
	isHeldForUndo,
	keepWayBack,
} from "~/server/services/email-change-undo";
import { cleanName } from "~/server/services/profile-name";
import {
	isStillChecked,
	lockCredential,
} from "~/server/services/protection-keys/password-writes";
import {
	changeUsername,
	logUsernameChange,
} from "~/server/services/username.service";
import type { Prisma } from "~prisma";

type AppDb = typeof globalDb;

/**
 * The caller's profile: identity fields, the pending email change and the
 * public page background. One implementation for the tRPC profile router
 * and /api/v1/profile; callers pass a user-scoped client.
 */

export const PROFILE_SELECT = {
	id: true,
	name: true,
	username: true,
	email: true,
	image: true,
	avatarPath: true,
	pendingEmail: true,
	pendingEmailExpiresAt: true,
	createdAt: true,
} as const;

export async function getProfile(db: AppDb, userId: string) {
	const row = await db.user.findUnique({
		where: { id: userId },
		select: PROFILE_SELECT,
	});
	if (!row)
		throw new TRPCError({ code: "NOT_FOUND", message: "User not found" });
	return row;
}

const IDENTITY_SELECT = {
	id: true,
	name: true,
	username: true,
	email: true,
} as const;

/** What an update answers: the identity fields as stored now. */
export type UpdatedIdentity = {
	id: string;
	name: string;
	username: string;
	email: string;
};

/**
 * The fields to change. A field left out keeps its stored value and is not
 * written, so a one-field save (or its Undo) never writes another field's
 * older value back.
 */
export interface ProfileChanges {
	name?: string;
	/** Lowercased before it is stored. */
	username?: string;
	/** Lowercased and trimmed before it is compared or stored. */
	email?: string;
	currentPassword?: string;
}

/** The identity column a change writes besides the email and the username. */
type IdentityWrite = { name?: string };
/** Writes the new username, if there is one, in the transaction of the save. */
type Rename = (tx: Prisma.TransactionClient) => Promise<void>;

// The password hash is auth data: the app role cannot read the account table,
// so it is read on the owner connection, for the caller's own id.
// A wrong password is what a stolen session would guess with, so the check
// spends one of the session's tries like a password change does. Typed text
// for an account that signs in with a derived secret spends none. Answers the
// hash it checked, which `whilePasswordStands` asks for.
async function assertPassword(
	userId: string,
	sessionId: string,
	password?: string,
): Promise<string> {
	if (!password) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Current password is required to change email",
		});
	}
	const credential = await globalDb.account.findFirst({
		where: { userId, providerId: "credential" },
	});
	if (!credential?.password) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Password verification is not available for this account",
		});
	}
	refuseTypedText(credential.password, password);
	await spendPasswordTry(userId, sessionId);
	const valid = await verify({ password, hash: credential.password });
	if (!valid) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Current password is incorrect",
		});
	}
	return credential.password;
}

async function assertEmailFree(db: AppDb, userId: string, email: string) {
	const taken = await db.user.findFirst({
		where: {
			OR: [{ email }, { pendingEmail: email }],
			id: { not: userId },
		},
		select: { id: true },
	});
	if (taken || (await isHeldForUndo(email, userId))) {
		throw new TRPCError({
			code: "CONFLICT",
			message: "Email is already in use",
		});
	}
}

/**
 * Writes on the owner connection, under the credential lock and only while the
 * stored hash is the one that was checked. A reset that commits between the
 * check and the write ends a pending change, so one written after it with the
 * old password would outlive that password.
 */
const whilePasswordStands = <T>(
	userId: string,
	checked: string,
	write: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> =>
	globalDb.$transaction(async (tx) => {
		await lockCredential(tx, userId);
		if (!(await isStillChecked(tx, userId, checked)))
			throw new TRPCError({
				code: "CONFLICT",
				message: "The password changed meanwhile. Try again.",
			});
		return write(tx);
	});

/**
 * Starts the two-step email change: the new address gets the link that
 * confirms it, the old one a link that only stops it (email-change-tokens.ts).
 * Emails go out in the background.
 */
async function startEmailChange(
	userId: string,
	checked: string,
	write: IdentityWrite,
	rename: Rename,
	newEmail: string,
): Promise<UpdatedIdentity> {
	const { confirm, stop, stored } = newEmailChangeTokens();
	const appUrl =
		env.PUBLIC_URL || env.NEXT_PUBLIC_APP_URL || "http://localhost:1997";
	const updated = await whilePasswordStands(userId, checked, async (tx) => {
		await rename(tx);
		return tx.user.update({
			select: IDENTITY_SELECT,
			where: { id: userId },
			data: {
				...write,
				pendingEmail: newEmail,
				pendingEmailToken: stored,
				pendingEmailExpiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
			},
		});
	});
	sendEmail(
		newEmail,
		emailSubject.emailChangeConfirm,
		getEmailChangeVerificationTemplate(
			`${appUrl}/auth/confirm-email?token=${confirm}`,
			newEmail,
		),
	).catch((err) =>
		console.error("Failed to send email change verification:", err),
	);
	// The address of the row as it was written, not of the session that asked.
	sendEmail(
		updated.email,
		emailSubject.emailChangeAlert,
		getEmailChangeAlertTemplate(
			`${appUrl}/auth/revert-email?token=${stop}`,
			newEmail,
		),
	).catch((err) => console.error("Failed to send email change alert:", err));
	return updated;
}

/**
 * Changes the given name, username and email. A new email needs the
 * current password; when the server can send email the change waits for
 * the new address to confirm it (`emailChangePending`). Otherwise it applies
 * at once, and nobody has proven the address: it is stored as not verified and
 * collects no guest data until an admin or a later mail verifies it.
 * All of it is written in one transaction, so a save that fails changes nothing.
 */
export async function updateProfile(
	db: AppDb,
	current: { id: string; username: string; email: string },
	input: ProfileChanges,
	sessionId: string,
): Promise<{
	emailChangePending: boolean;
	user: UpdatedIdentity;
	/** The current password was checked, which spent one try. */
	passwordChecked: boolean;
}> {
	const userId = current.id;
	const write: IdentityWrite = {
		...(input.name !== undefined ? { name: cleanName(input.name) } : {}),
	};
	const username = input.username?.toLowerCase();
	const email = input.email?.toLowerCase().trim();
	const newEmail =
		email !== undefined && email !== current.email ? email : null;
	// Everything that can refuse comes before the first write.
	let checked = "";
	if (newEmail !== null) {
		checked = await assertPassword(userId, sessionId, input.currentPassword);
		await assertEmailFree(db, userId, newEmail);
	}
	const newUsername =
		username !== undefined && username !== current.username ? username : null;
	let previousUsername: string | null = null;
	const rename: Rename = async (tx) => {
		if (newUsername !== null)
			previousUsername = await changeUsername(tx, userId, newUsername);
	};
	const logRename = () => {
		if (newUsername !== null && previousUsername !== null)
			logUsernameChange(userId, previousUsername, newUsername);
	};
	if (newEmail !== null && (await isEmailDeliveryEnabled())) {
		const user = await startEmailChange(
			userId,
			checked,
			write,
			rename,
			newEmail,
		);
		logRename();
		return { emailChangePending: true, user, passwordChecked: true };
	}
	// The email column is not writable by the app role: an immediate change
	// (no email delivery) goes through the owner connection, for the caller's
	// own id only.
	// A reset link sent to the old address goes with it, in the same transaction, under the row lock a link is issued with.
	let user: UpdatedIdentity;
	if (newEmail !== null)
		user = await whilePasswordStands(userId, checked, async (tx) => {
			await rename(tx);
			// Redundant today: the UPDATE below takes the same row lock. Kept first so
			// a statement added before the UPDATE stays safe against a link being made.
			await lockUserRow(tx, userId);
			const updated = await tx.user.update({
				where: { id: userId },
				data: {
					...write,
					email: newEmail,
					emailVerified: false,
					// Its stop link went to the address this one replaces.
					...NO_PENDING_CHANGE,
				},
				select: IDENTITY_SELECT,
			});
			await deleteUserResetTokens(tx, userId);
			return updated;
		});
	else {
		const save = {
			where: { id: userId },
			data: write,
			select: IDENTITY_SELECT,
		};
		// The app role cannot write a username, so a save with a new one goes
		// through the owner connection as a whole.
		user =
			newUsername !== null
				? await globalDb.$transaction(async (tx) => {
						await rename(tx);
						return tx.user.update(save);
					})
				: await db.user.update(save);
	}
	logRename();
	return {
		emailChangePending: false,
		user,
		passwordChecked: newEmail !== null,
	};
}

/** An email change waiting for its new address, as it was read. */
export interface PendingEmailChange {
	userId: string;
	newEmail: string;
	/** `pendingEmailToken` as stored: names this change and no other. */
	stored: string;
}

/**
 * The write behind a confirmed email change: the new address, its credential
 * account key (better-auth uses the email as accountId) and the end of every
 * reset link made for the old address, in one transaction so a failure keeps
 * the old address. The old mailbox keeps a way back (email-change-undo.ts).
 * Refused when the change was stopped, canceled or replaced since it was read.
 * Runs on the owner connection.
 */
export async function applyConfirmedEmail(
	client: Pick<AppDb, "$transaction">,
	{ userId, newEmail, stored }: PendingEmailChange,
): Promise<void> {
	await client.$transaction(async (tx) => {
		// The credential row first, then the user row, as every password write
		// takes them (they end a pending change): the reverse could deadlock.
		await lockCredential(tx, userId);
		// The address the change replaces, read under the lock a link is made with.
		const oldEmail = await lockUserRow(tx, userId);
		const before = await tx.user.findUnique({
			where: { id: userId },
			select: { emailVerified: true },
		});
		const { count } = await tx.user.updateMany({
			where: { id: userId, pendingEmailToken: stored },
			data: {
				email: newEmail,
				emailVerified: true,
				...NO_PENDING_CHANGE,
			},
		});
		if (count === 0 || oldEmail === null) throw deadConfirmLink();
		await keepWayBack(tx, {
			userId,
			previousEmail: oldEmail,
			wasVerified: before?.emailVerified ?? false,
			newEmail,
			stored,
		});
		await tx.account.updateMany({
			where: { userId, providerId: "credential", accountId: oldEmail },
			data: { accountId: newEmail },
		});
		await deleteUserResetTokens(tx, userId);
	});
}

export async function getBackgroundSettings(
	db: AppDb,
	userId: string,
): Promise<BackgroundSettings> {
	const setting = await db.userPageSetting.findUnique({
		where: { userId_page: { userId, page: "PROFILE" } },
		select: { settings: true },
	});
	const parsed = backgroundSettingsSchema.safeParse(setting?.settings);
	return parsed.success ? parsed.data : defaultBackgroundSettings;
}

export async function saveBackgroundSettings(
	db: AppDb,
	userId: string,
	settings: BackgroundSettings,
): Promise<BackgroundSettings> {
	await db.userPageSetting.upsert({
		where: { userId_page: { userId, page: "PROFILE" } },
		create: { userId, page: "PROFILE", settings },
		update: { settings },
	});
	return settings;
}
