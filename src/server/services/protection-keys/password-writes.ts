/**
 * What a password write must settle first when the account has a protection
 * key set (E2EE K1). With keys, the stored hash is the hash of a sign-in
 * secret only the person's devices can derive, so a server-side password
 * change would lock them out of their data and a reset would strand the keys.
 *
 * Every hash writer (changeOwnPassword, the email reset, the admin reset, and
 * enable, rotate and the recovery commit) runs an interactive owner transaction,
 * takes the credential row lock here first and checks for a key set under it.
 * Enable takes the same lock, so a writer that waited sees the key set it
 * created. The five that follow a check share `swapCredentialHash`. What the
 * stored value looks like is credential.ts's.
 */
import { isProtected } from "@retrospend/api-contract/protection-state";
import { TRPCError } from "@trpc/server";
import type { Prisma, PrismaClient } from "~prisma";
import {
	formOf,
	type StoredCredential,
	type StoredForm,
} from "../auth/credential";
import { deleteUserResetTokens } from "../auth/reset-tokens";
import { clearPendingEmailChange } from "../email-change-tokens";

/**
 * The account has Advanced protection keys, so the server cannot set its
 * password. Clients show the locked-feature reason by the `protected_password`
 * problem code, never by this message.
 */
export class ProtectedPasswordError extends TRPCError {
	constructor() {
		super({ code: "FORBIDDEN", message: "The password is protected" });
	}
}

type KeyedState = { hasKeySet: boolean; protectionState: string | null };

/**
 * Locks the user's credential account row until the transaction ends and says
 * whether a key set exists, or null when there is no credential account. Two
 * statements on purpose: a row lock that had to wait re-checks only the locked
 * row, so a key set committed while we waited is not seen by a subselect in the
 * same statement. The second statement takes a fresh snapshot.
 */
export async function lockCredential(
	tx: Prisma.TransactionClient,
	userId: string,
): Promise<KeyedState | null> {
	const locked = await tx.$queryRaw<{ id: string }[]>`
		SELECT "id" FROM "account"
		WHERE "userId" = ${userId} AND "providerId" = 'credential'
		FOR UPDATE`;
	if (locked.length === 0) return null;
	const [state] = await tx.$queryRaw<
		{ hasKeySet: boolean; protectionState: string | null }[]
	>`
		SELECT EXISTS (SELECT 1 FROM "protection_key_set" WHERE "userId" = ${userId}) AS "hasKeySet",
		       (SELECT "protectionState"::text FROM "user" WHERE "id" = ${userId}) AS "protectionState"`;
	return state ?? { hasKeySet: false, protectionState: null };
}

/**
 * Whether the stored hash is still the one the caller checked a password
 * against. Ask it after `lockCredential`, in the same transaction: a check
 * outside it proves the password of then, not of now.
 */
export async function isStillChecked(
	tx: Prisma.TransactionClient,
	userId: string,
	checked: string,
): Promise<boolean> {
	const row = await tx.account.findFirst({
		where: { userId, providerId: "credential" },
		select: { password: true },
	});
	return row?.password === checked;
}

/** Whether the user has a key set, outside any lock (a cheap early answer). */
export async function hasKeySet(
	client: Pick<Prisma.TransactionClient, "protectionKeySet">,
	userId: string,
): Promise<boolean> {
	const row = await client.protectionKeySet.findUnique({
		where: { userId },
		select: { userId: true },
	});
	return row !== null;
}

export type SwapRefusal =
	/** The account has no credential row. */
	| "no_credential"
	/** The caller needs a keyless account and a key set exists. */
	| "keys_present"
	/** The caller needs a keyed account and no key set exists. */
	| "keys_missing"
	/** The caller may only write while protection is off, and it is on. */
	| "protected"
	/** The row signs in another way than the writer needs (typed or derived). */
	| "wrong_form"
	/** The stored hash is no longer the one the caller checked. */
	| "hash_changed";

export type CredentialSwap =
	| { ok: true; signedOut: number }
	| { ok: false; refusal: SwapRefusal };

/** `endSessions` for everyone, in its own transaction (callers with no transaction of their own). */
export const endAllSessions = (
	db: Pick<PrismaClient, "$transaction">,
	userId: string,
): Promise<number> =>
	db.$transaction((tx) => endSessions(tx, userId, { endAll: true }));

/**
 * Every caller of `swapCredentialHash` names itself, so the list of paths that
 * write a password hash after a check is the type, and a new writer must be
 * added here (and to the test that holds one case per member) before it
 * compiles.
 */
export const SWAP_WRITERS = [
	"change",
	"enable",
	"replace",
	"rotate",
	"recovery",
	"move",
] as const;
export type SwapWriter = (typeof SWAP_WRITERS)[number];

/**
 * What each writer needs, decided here and nowhere else. `keys`: whether the
 * account must be without or with a key set. `sessions`: whether the caller's
 * own session stays (the person is signed in and changing it), every session
 * ends (a recovery has no session of its own to keep), or none does (a move
 * stores the same password in the new form, so nobody was signed in with
 * anything else). `from`: the form the row must be in. Turning on needs a
 * derived secret, so typed text never meets a keyed row; a move needs an old one.
 * `newPassword`: the person has another password after it, which ends a pending
 * email change (email-change-tokens.ts). The others store the password they
 * checked in another form, and a move runs by itself at a sign-in.
 * `whileOff`: the write puts another key set in the place of the one there is,
 * which is the only way into sealed data, so protection must be off. A turn-on
 * in flight holds the credential row (protection/commit.ts), so the state read
 * under that lock is the one it leaves.
 */
const SWAP_RULES: Record<
	SwapWriter,
	{
		keys: "absent" | "present";
		sessions: "keep" | "endAll" | "endNone";
		newPassword: boolean;
		from?: StoredForm;
		whileOff?: true;
	}
> = {
	change: { keys: "absent", sessions: "keep", newPassword: true },
	enable: {
		keys: "absent",
		sessions: "keep",
		newPassword: false,
		from: "argon2id",
	},
	replace: {
		keys: "present",
		sessions: "keep",
		newPassword: false,
		from: "keys",
		whileOff: true,
	},
	rotate: { keys: "present", sessions: "keep", newPassword: true },
	recovery: { keys: "present", sessions: "endAll", newPassword: true },
	move: {
		keys: "absent",
		sessions: "endNone",
		newPassword: false,
		from: "old",
	},
};

/** Which sessions survive the write: one of them, or none. */
export type SessionPolicy = { keep: string } | { endAll: true };
/** A swap may also end none. */
export type SwapSessions = SessionPolicy | { endNone: true };

/**
 * The one place a user's sessions end for a security reason (a password write,
 * an address change cancelled, an account disabled). Besides the sessions it
 * deletes the user's device codes: a code approved at /device while an attacker
 * had the password lets whoever holds it poll for a new session for 30 minutes,
 * so leaving it would undo "signed out everywhere". Runs on the owner
 * connection (the app role cannot write either table). Returns how many
 * sessions ended.
 */
export async function endSessions(
	tx: Pick<Prisma.TransactionClient, "session" | "deviceCode">,
	userId: string,
	policy: SessionPolicy,
): Promise<number> {
	const ended = await tx.session.deleteMany({
		where: "keep" in policy ? { userId, id: { not: policy.keep } } : { userId },
	});
	await tx.deviceCode.deleteMany({ where: { userId } });
	return ended.count;
}

/**
 * Ends every browser session of everyone: a session with no client id. The
 * phone app's and the device sessions carry one and stay, and so do device
 * codes. Not for a security reason, so not `endSessions`: a script runs it once,
 * at the release that moves old accounts at their next web sign-in
 * (scripts/end-browser-sessions.ts).
 */
export async function endBrowserSessions(
	db: Pick<PrismaClient, "session">,
): Promise<number> {
	const ended = await db.session.deleteMany({ where: { clientId: null } });
	return ended.count;
}

/**
 * The one write of a password hash that follows a check. For the person's own
 * change, the turn-on of protection keys and the rotation the check is the
 * current password; for the recovery commit it is the reset token and the
 * recovery proof, which the caller verified and spent in the same transaction.
 * The caller verified `checked` outside the transaction, because hashing is
 * slow; this locks the credential row, checks the key set rule of `writer`
 * under the lock, and replaces the hash only if it is still `checked`, so a
 * reset or another change that committed in between is a refusal, not an
 * overwrite. On success the sessions end as `sessions` says (every other one,
 * all, or none), a pending email change ends when the password is new, and the
 * user's pending reset links go too when `dropResetLinks` is set (reset-tokens.ts). Nothing is written on a refusal, so the caller throws
 * its own error for it. A `sessions` that does not fit `writer` is a bug in the
 * caller and throws before anything is locked.
 */
export async function swapCredentialHash(
	tx: Prisma.TransactionClient,
	input: {
		writer: SwapWriter;
		userId: string;
		checked: string;
		hashed: StoredCredential;
		sessions: SwapSessions;
		dropResetLinks?: boolean;
	},
): Promise<CredentialSwap> {
	const { userId, sessions } = input;
	// Own keys only: "constructor" or "toString" must not pass for a writer.
	if (!Object.hasOwn(SWAP_RULES, input.writer))
		throw new Error("Unknown password writer");
	const rule = SWAP_RULES[input.writer];
	if (!(rule.sessions in sessions))
		throw new Error(`The ${input.writer} writer cannot end sessions this way`);
	const locked = await lockCredential(tx, userId);
	if (!locked) return { ok: false, refusal: "no_credential" };
	if (rule.keys === "absent" && locked.hasKeySet)
		return { ok: false, refusal: "keys_present" };
	if (rule.keys === "present" && !locked.hasKeySet)
		return { ok: false, refusal: "keys_missing" };
	if (rule.whileOff && isProtected(locked.protectionState))
		return { ok: false, refusal: "protected" };
	// The write below holds the row to `checked`, so its form is the row's.
	if (rule.from && formOf(input.checked) !== rule.from)
		return { ok: false, refusal: "wrong_form" };
	const swapped = await tx.account.updateMany({
		where: { userId, providerId: "credential", password: input.checked },
		data: { password: input.hashed },
	});
	if (swapped.count !== 1) return { ok: false, refusal: "hash_changed" };
	const signedOut =
		"endNone" in sessions ? 0 : await endSessions(tx, userId, sessions);
	if (rule.newPassword) await clearPendingEmailChange(tx, userId);
	if (input.dropResetLinks) await deleteUserResetTokens(tx, userId);
	return { ok: true, signedOut };
}

/**
 * Removes a key set and what was sealed under it. Only for a caller that saw,
 * under the credential lock, that protection is off: records sealed under the
 * removed keys can never be opened, and while the state is OFF the plaintext
 * still exists, so nothing is lost. The key set delete waits for a vault writer
 * that holds the row FOR SHARE (vault-api.service.ts), so the last statement
 * sees the rows that writer committed; a writer that comes later finds another
 * key set or none. Runs on the owner connection: the app role cannot delete
 * vault rows.
 */
export async function removeKeySet(
	tx: Prisma.TransactionClient,
	userId: string,
): Promise<void> {
	await tx.protectionKeyWrap.deleteMany({ where: { userId } });
	await tx.protectionKeySet.deleteMany({ where: { userId } });
	await tx.$executeRaw`DELETE FROM "vault_record" WHERE "userId" = ${userId}`;
}

/**
 * A reset (the person forgot the password, or an admin sets one). While
 * nothing is sealed (`OFF`) the keys protect no data, so they are removed in
 * the caller's transaction, with the new hash, and the account returns to a
 * plain password, and the vault rows sealed under them go too. Anything else is
 * refused: the keys are the only way back into sealed data. The audit entry carries ids only.
 */
export type ResetBy =
	| { kind: "email" }
	| { kind: "admin"; adminId: string }
	/** The owner script (one-time-password.ts). It never removes keys. */
	| { kind: "script" };

export async function settleKeysForReset(
	tx: Prisma.TransactionClient,
	userId: string,
	state: KeyedState,
	by: ResetBy,
): Promise<{ keysRemoved: boolean }> {
	const protection = isProtected(state.protectionState);
	if (by.kind === "script" && (state.hasKeySet || protection))
		throw new ProtectedPasswordError();
	if (!state.hasKeySet) return { keysRemoved: false };
	if (protection) throw new ProtectedPasswordError();
	await removeKeySet(tx, userId);
	await tx.eventLog.create({
		data: {
			eventType: "PASSWORD_RESET",
			userId,
			metadata: {
				reason: "protection_keys_removed",
				action: by.kind === "admin" ? "admin_reset" : "email_reset",
				adminId: by.kind === "admin" ? by.adminId : undefined,
			},
		},
	});
	return { keysRemoved: true };
}
