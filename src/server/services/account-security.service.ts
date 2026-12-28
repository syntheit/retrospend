/**
 * Password and signed-in sessions, shared by the web (profile.changePassword)
 * and /api/v1 (POST /me/password, GET and DELETE /me/sessions). Who may call
 * them is decided by the transport; these act on the caller's own rows only.
 * Runs on the global client with an explicit user filter: session and account
 * rows belong to auth, not to row-level security.
 */
import { parseCredentialText } from "@retrospend/crypto";
import { TRPCError } from "@trpc/server";
import { MOBILE_CLIENT_ID } from "~/server/api/v1/scopes";
import { db } from "~/server/db";
import { deleteAllAccessTokens } from "~/server/services/api-v1/token.service";
import { clearPendingEmailChange } from "~/server/services/email-change-tokens";
import {
	consumeRateLimit,
	giveBackRateLimit,
} from "./api-v1/rate-limit.service";
import {
	CredentialMismatchError,
	formOf,
	isCredentialOf,
	newCredential,
	refuseTypedText,
	type ServerMadeCredential,
	type StoredCredential,
	verify,
} from "./auth/credential";
import {
	deleteUserResetTokens,
	PLAIN_RESET_ORIGINS,
	spendResetToken,
} from "./auth/reset-tokens";
import { leaveSignInPass } from "./auth/sign-in-pass";
import {
	endSessions,
	hasKeySet,
	lockCredential,
	ProtectedPasswordError,
	type ResetBy,
	settleKeysForReset,
	swapCredentialHash,
} from "./protection-keys/password-writes";

/**
 * A wrong current password is what a stolen session can try, so every try
 * counts: 5 per session in 15 minutes, so one session cannot use up the
 * owner's tries, and a looser 20 per user across all their sessions.
 */
const TRIES = { perSession: 5, perUser: 20, windowMs: 15 * 60_000 } as const;

/** The caller has used their tries; `retryAfterSeconds` says when to come back. */
export class PasswordTriesExceededError extends TRPCError {
	constructor(readonly retryAfterSeconds: number) {
		super({
			code: "TOO_MANY_REQUESTS",
			message: "Too many tries. Try again later.",
		});
	}
}

/** One counted password try: each counter it is on, with the window it was counted in. */
export type PasswordTry = readonly { key: string; windowStart: Date }[];

/**
 * What a proved secret may start, per account. A right secret gets its password
 * try back, so what is heavy or sends mail needs a limit of its own.
 */
const PROVED_RUNS = { limit: 20, windowMs: 15 * 60_000 } as const;

/** Counts one such run; throws `PasswordTriesExceededError` past the limit. */
export async function countProvedRun(
	kind: "protection-switch" | "protection-enable",
	userId: string,
): Promise<void> {
	const { allowed, retryAfterSeconds } = await consumeRateLimit(
		`${kind}:${userId}`,
		PROVED_RUNS.limit,
		PROVED_RUNS.windowMs,
	);
	if (!allowed) throw new PasswordTriesExceededError(retryAfterSeconds);
}

/**
 * Counts one try at the current password for this session and user. The
 * password change and the Advanced protection turn-on share the counters:
 * both are what a stolen session would guess with.
 */
export async function spendPasswordTry(
	userId: string,
	sessionId: string,
): Promise<PasswordTry> {
	const keys = [
		`pwchange:${userId}:${sessionId}`,
		`pwchange:${userId}`,
	] as const;
	const session = await consumeRateLimit(
		keys[0],
		TRIES.perSession,
		TRIES.windowMs,
	);
	if (!session.allowed)
		throw new PasswordTriesExceededError(session.retryAfterSeconds);
	const user = await consumeRateLimit(keys[1], TRIES.perUser, TRIES.windowMs);
	if (!user.allowed)
		throw new PasswordTriesExceededError(user.retryAfterSeconds);
	return [
		{ key: keys[0], windowStart: session.windowStart },
		{ key: keys[1], windowStart: user.windowStart },
	];
}

/**
 * Gives back a try whose proof was right, so the owner's own successes never
 * lock them out. Counted first and given back after, so guesses that run side
 * by side are still counted, and never more than this one: a right proof does not
 * hand whoever guesses beside it a fresh set of tries.
 */
export async function returnPasswordTry(spent: PasswordTry): Promise<void> {
	for (const { key, windowStart } of spent)
		await giveBackRateLimit(key, windowStart);
}

/**
 * What holding a reset link and guessing at the recovery key can try: 5 per
 * link and a looser 10 per user across their links, in an hour. A link is
 * single use, so a person needs a begin, a commit and one spare.
 */
export const RECOVERY_TRIES = {
	perToken: 5,
	perUser: 10,
	windowMs: 60 * 60_000,
} as const;

/** The caller has used their recovery tries; `retryAfterSeconds` says when to come back. */
export class RecoveryTriesExceededError extends TRPCError {
	constructor(readonly retryAfterSeconds: number) {
		super({
			code: "TOO_MANY_REQUESTS",
			message: "Too many tries. Try again later.",
		});
	}
}

/**
 * Counts one try at the recovery key for this reset link and user. Recovery
 * begin and commit each spend one (the check spends none), after the link was
 * found and before the proof is compared. `tokenHash` is the stored hash of the
 * link, never the raw token, so the counter table never holds a usable secret.
 * The only owner of these limits; the per-IP limit is the route's.
 */
export async function spendRecoveryTry(
	userId: string,
	tokenHash: string,
): Promise<void> {
	const token = await consumeRateLimit(
		`recovery:token:${tokenHash}`,
		RECOVERY_TRIES.perToken,
		RECOVERY_TRIES.windowMs,
	);
	if (!token.allowed)
		throw new RecoveryTriesExceededError(token.retryAfterSeconds);
	const user = await consumeRateLimit(
		`recovery:user:${userId}`,
		RECOVERY_TRIES.perUser,
		RECOVERY_TRIES.windowMs,
	);
	if (!user.allowed)
		throw new RecoveryTriesExceededError(user.retryAfterSeconds);
}

export const WRONG_PASSWORD_MESSAGE = "Current password is incorrect";

/**
 * Changes the password after checking the current one, then signs out every
 * other session of the user (the one making the change stays) and drops the
 * pending reset links. The tries are
 * counted before the check (TRIES). Neither password is logged or returned.
 * An account with Advanced protection keys is refused (`protected_password`):
 * its keys are wrapped under the password. The check runs before a try is
 * spent and the password is verified, so that account hears the real reason
 * instead of "incorrect", and again under the credential row lock
 * (swapCredentialHash), so a concurrent enable cannot slip between the verify
 * and the write. The write replaces only the hash that was verified.
 * Typed text as the new password, and as the current one of an account that
 * signs in with a derived secret, is refused before a try is spent
 * (`typed_password_refused`), so every change stores the derived form.
 */
export async function changeOwnPassword(input: {
	userId: string;
	keepSessionId: string;
	currentPassword: string;
	newPassword: string;
	/**
	 * The same request already spent its try on this password (the email check
	 * of user.updateProfile), so one request counts once.
	 */
	tryAlreadySpent?: boolean;
}): Promise<{ signedOut: number }> {
	// A keyed account hears the real reason before any try is spent.
	if (await hasKeySet(db, input.userId)) throw new ProtectedPasswordError();

	const credential = await db.account.findFirst({
		where: { userId: input.userId, providerId: "credential" },
		select: { password: true },
	});
	if (!credential?.password) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Password change is not available for this account",
		});
	}
	const checked = credential.password;
	refuseTypedText(checked, input.currentPassword);
	const hashed = newCredential(input.newPassword);
	if (!input.tryAlreadySpent)
		await spendPasswordTry(input.userId, input.keepSessionId);
	const valid = await verify({
		password: input.currentPassword,
		hash: checked,
	});
	if (!valid)
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: WRONG_PASSWORD_MESSAGE,
		});

	const swapped = await db.$transaction((tx) =>
		swapCredentialHash(tx, {
			writer: "change",
			userId: input.userId,
			checked,
			hashed,
			sessions: { keep: input.keepSessionId },
			// A link asked for earlier would set another password around this one.
			dropResetLinks: true,
		}),
	);
	if (swapped.ok) return { signedOut: swapped.signedOut };
	if (swapped.refusal === "keys_present") throw new ProtectedPasswordError();
	if (swapped.refusal === "hash_changed")
		throw new TRPCError({
			code: "CONFLICT",
			message: "The password changed meanwhile. Try again.",
		});
	throw new TRPCError({
		code: "BAD_REQUEST",
		message: "Password change is not available for this account",
	});
}

const alreadyMoved = () =>
	new TRPCError({ code: "CONFLICT", message: "This account has moved" });

/**
 * Moves an account that signs in with typed text to the derived form, with the
 * password it has: the web calls it right after a sign-in, with what was typed
 * and the credential text it derived from it. Nobody is signed out and no reset
 * link is dropped, since the password is the same: the server derives it once
 * more and refuses a credential of another one (`credential_mismatch`), which
 * would lock the person out. A wrong password costs a try; a keyed account, one
 * that has moved and a malformed credential cost none.
 */
export async function moveOwnSignIn(input: {
	userId: string;
	sessionId: string;
	currentPassword: string;
	newPassword: string;
}): Promise<void> {
	const { userId } = input;
	if (!parseCredentialText(input.newPassword))
		throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid credential" });
	if (await hasKeySet(db, userId)) throw new ProtectedPasswordError();
	const credential = await db.account.findFirst({
		where: { userId, providerId: "credential" },
		select: { password: true },
	});
	const checked = credential?.password;
	if (!checked || formOf(checked) !== "old") throw alreadyMoved();
	await spendPasswordTry(userId, input.sessionId);
	if (!(await verify({ password: input.currentPassword, hash: checked })))
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: WRONG_PASSWORD_MESSAGE,
		});
	if (!(await isCredentialOf(input.newPassword, input.currentPassword)))
		throw new CredentialMismatchError();
	const hashed = newCredential(input.newPassword);
	await db.$transaction(async (tx) => {
		const swapped = await swapCredentialHash(tx, {
			writer: "move",
			userId,
			checked,
			hashed,
			sessions: { endNone: true },
		});
		if (!swapped.ok) {
			if (swapped.refusal === "keys_present")
				throw new ProtectedPasswordError();
			throw alreadyMoved();
		}
		await tx.eventLog.create({
			data: {
				eventType: "USER_UPDATED",
				userId,
				metadata: { reason: "sign_in_moved" },
			},
		});
	});
}

/**
 * Writes a reset password hash (the email reset and the admin reset) and ends
 * every session and access token of the user, in one owner transaction that takes the
 * credential row lock first. An account with protection keys has them removed
 * with the new hash while nothing is sealed, and is refused otherwise
 * (settleKeysForReset). `token` is a reset token, spent first in the same
 * transaction (reset-tokens.ts: a spent, expired or other user's token rolls
 * everything back), and every other pending link of the user goes with the
 * reset, a pending email change too. Without a credential account the email reset still ends the
 * sessions (`continue`); the admin reset answers not found and changes nothing.
 * `auditReason` writes the audit entry in the same transaction. `serverMade`
 * is a password the operator hands over: it leaves the pass that lets the
 * person in past a stranger's guesses (sign-in-pass.ts).
 */
export async function resetPasswordHash(
	input: {
		userId: string;
		by: ResetBy;
		token?: string;
		auditReason?: "owner_script";
		whenNoCredential: "continue" | "not_found";
	} & ({ hashed: StoredCredential } | { serverMade: ServerMadeCredential }),
): Promise<void> {
	const hashed = "serverMade" in input ? input.serverMade : input.hashed;
	await db.$transaction(async (tx) => {
		// The credential row first, then the link, as every other writer takes
		// them (swapCredentialHash locks, then drops links): the reverse order
		// could deadlock with a recovery commit on the same user.
		const locked = await lockCredential(tx, input.userId);
		// Before any link: making one locks the user row, then the links.
		await clearPendingEmailChange(tx, input.userId);
		if (input.token)
			await spendResetToken(tx, {
				token: input.token,
				userId: input.userId,
				origins: PLAIN_RESET_ORIGINS,
			});
		if (locked) {
			await settleKeysForReset(tx, input.userId, locked, input.by);
			await tx.account.updateMany({
				where: { userId: input.userId, providerId: "credential" },
				data: { password: hashed },
			});
			if ("serverMade" in input)
				await leaveSignInPass(tx, input.userId, input.serverMade);
		} else if (input.whenNoCredential === "not_found") {
			throw new TRPCError({
				code: "NOT_FOUND",
				message: "User does not have a credential account",
			});
		}
		await endSessions(tx, input.userId, { endAll: true });
		await deleteAllAccessTokens(tx, input.userId);
		await deleteUserResetTokens(tx, input.userId);
		if (input.auditReason)
			await tx.eventLog.create({
				data: {
					eventType: "PASSWORD_RESET",
					userId: input.userId,
					metadata: { reason: input.auditReason },
				},
			});
	});
}

/**
 * Replaces the pending email verification token for an address. Verification
 * tokens are auth data the app role cannot touch, so this runs on the owner
 * connection; the caller passes the signed-in user's own address.
 */
export async function storeEmailVerificationToken(
	identifier: string,
	token: string,
	expires: Date,
): Promise<void> {
	await db.$transaction([
		db.verificationToken.deleteMany({ where: { identifier } }),
		db.verificationToken.create({ data: { identifier, token, expires } }),
	]);
}

export type SessionKind = "web" | "mobile" | "device";

export type OwnSession = {
	id: string;
	kind: SessionKind;
	clientId: string | null;
	userAgent: string | null;
	current: boolean;
	createdAt: Date;
	lastUsedAt: Date;
};

function kindOf(clientId: string | null): SessionKind {
	if (clientId === MOBILE_CLIENT_ID) return "mobile";
	return clientId ? "device" : "web";
}

/** The user's live sessions, most recently used first. Never their tokens. */
export async function listOwnSessions(
	userId: string,
	currentSessionId: string,
	now = new Date(),
): Promise<OwnSession[]> {
	const rows = await db.session.findMany({
		where: { userId, expiresAt: { gt: now } },
		select: {
			id: true,
			clientId: true,
			userAgent: true,
			createdAt: true,
			updatedAt: true,
		},
		orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
	});
	return rows.map((r) => ({
		id: r.id,
		kind: kindOf(r.clientId),
		clientId: r.clientId,
		userAgent: r.userAgent,
		current: r.id === currentSessionId,
		createdAt: r.createdAt,
		lastUsedAt: r.updatedAt,
	}));
}

/**
 * Signs out one of the user's other sessions: its token stops working on its
 * next request. Another user's session, or none, is not found; the current
 * one is refused, since signing out here also clears the device.
 */
export async function endOwnSession(
	userId: string,
	currentSessionId: string,
	sessionId: string,
): Promise<void> {
	if (sessionId === currentSessionId)
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "This is the session you are using. Sign out instead.",
		});
	const { count } = await db.session.deleteMany({
		where: { id: sessionId, userId },
	});
	if (count === 0) throw new TRPCError({ code: "NOT_FOUND" });
}
