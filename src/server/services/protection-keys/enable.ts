/**
 * Turns on Advanced protection keys for an account that signs in with a
 * derived secret and has no keys yet (E2EE K1): the person's device made the
 * keys and a new sign-in secret (the auth key), and this writes them together
 * with the new password hash in one owner transaction. Nothing is sealed here; `protectionState`
 * stays OFF.
 *
 * What it needs first, because a stolen session must not be able to move the
 * account to a password only the thief knows: a session made in the last 10
 * minutes, the current sign-in secret (counted as a try, like a password
 * change; an account that still signs in with typed text is refused as
 * `account_not_moved`, so typed text never meets a keyed account), the
 * two-factor code when it is on, and a verified email. The recovery auth key
 * rides along: only its SHA-256 is stored, so a later recovery can prove the
 * recovery key without the server being able to use it. What it does after:
 * every other session ends, pending reset links are removed (they would write
 * a hash around the keys), an audit entry (ids only) and an email.
 *
 * `replace` puts the new set in the place of one there is, for a phone that did
 * not make that one: it turns protection on only with keys of its own, as a
 * server or a web page could have made the others. The same checks hold, the
 * proof is the current set's sign-in secret, and protection must be off (the
 * `replace` writer, password-writes.ts); what was sealed under the old set goes.
 *
 * The slow work (the password check and the hash) runs before the transaction,
 * so the credential row lock is held briefly; the transaction then swaps the
 * hash only if it is still the one that was checked.
 */

import {
	ENABLE_WRAP_ROLES,
	type EnableProtection,
} from "@retrospend/api-contract";
import { isSignInSecret } from "@retrospend/crypto";
import { db } from "~/server/db";
import { emailSubject } from "~/server/email-copy";
import { getProtectionEnabledAlertTemplate } from "~/server/email-templates";
import {
	countProvedRun,
	returnPasswordTry,
	spendPasswordTry,
} from "../account-security.service";
import {
	formOf,
	keyedCredential,
	refuseTypedText,
	verify,
} from "../auth/credential";
import { EnableProtectionError, ProtectionKeysError } from "./errors";
import { hasKeySet, removeKeySet, swapCredentialHash } from "./password-writes";
import {
	applyKeyChanges,
	getKeySet,
	type KeyChanges,
} from "./protection-keys.service";
import { bytes, invalid, readCredentialHash, sendNotice } from "./shared";
import { verifyTwoFactorCode } from "./two-factor";
import { hashRecoveryProof, validateKeyChanges } from "./validate";

/** How old the calling session may be, by `session.createdAt`. */
export const FRESH_SESSION_MS = 10 * 60_000;

/** The request as a key change: exactly the four wraps a new set starts with. */
function toKeyChanges(body: EnableProtection): KeyChanges {
	if (!isSignInSecret(body.authKey)) invalid();
	const roles = body.wraps.map((w) => w.role).sort();
	if (roles.join() !== [...ENABLE_WRAP_ROLES].sort().join()) invalid();
	return {
		baseVersion: 0,
		set: {
			kdfSalt: bytes(body.kdf.salt),
			kdfMemoryKiB: body.kdf.memoryKiB,
			kdfPasses: body.kdf.passes,
			publicKey: bytes(body.publicKey),
		},
		// Only the hash is kept: the proof itself is never stored or logged.
		recoveryHash: hashRecoveryProof(body.recoveryAuthKey),
		put: body.wraps.map((w) => ({
			...(w.id && { id: w.id }),
			role: w.role,
			targetId: w.targetId,
			wrapped: bytes(w.wrapped),
		})),
		remove: [],
	};
}

export type EnableResult = {
	version: number;
	createdAt: Date;
	signedOut: number;
};

/** The two ways in: a first set, or another one in the place of what is there. */
const WAYS = {
	enable: { form: "argon2id", isKeyed: false, reason: "created" },
	replace: { form: "keys", isKeyed: true, reason: "replaced" },
} as const;

export async function enableProtection(
	input: { userId: string; sessionId: string; body: EnableProtection },
	now = new Date(),
): Promise<EnableResult> {
	const { userId, sessionId, body } = input;
	const changes = toKeyChanges(body);
	const writer = body.replace ? "replace" : "enable";
	const way = WAYS[writer];
	const refuseOther = async () => {
		if ((await hasKeySet(db, userId)) !== way.isKeyed)
			throw new ProtectionKeysError("conflict");
	};
	validateKeyChanges(userId, changes, "enable");

	const [user, session] = await Promise.all([
		db.user.findUnique({
			where: { id: userId },
			select: { email: true, emailVerified: true, twoFactorEnabled: true },
		}),
		db.session.findFirst({
			where: { id: sessionId, userId },
			select: { createdAt: true },
		}),
	]);
	if (!user || !session) throw new EnableProtectionError("session_not_fresh");
	if (now.getTime() - session.createdAt.getTime() > FRESH_SESSION_MS)
		throw new EnableProtectionError("session_not_fresh");
	if (!user.emailVerified)
		throw new EnableProtectionError("email_not_verified");
	// A cheap early answer; the transaction decides under the lock.
	await refuseOther();

	const checked = await readCredentialHash(userId);
	if (!checked) throw new EnableProtectionError("no_password");
	if (formOf(checked) !== way.form) {
		// A turn-on that committed since the first look left a keyed row.
		await refuseOther();
		throw new EnableProtectionError("account_not_moved");
	}
	refuseTypedText(checked, body.currentPassword);
	const spent = await spendPasswordTry(userId, sessionId);
	if (!(await verify({ password: body.currentPassword, hash: checked }))) {
		// A turn-on that committed since the first look replaced the hash, so the
		// old secret no longer matches it: that is a conflict, not a typo.
		await refuseOther();
		throw new EnableProtectionError("wrong_password");
	}
	if (user.twoFactorEnabled) {
		if (!body.totpCode) throw new EnableProtectionError("two_factor_required");
		if (!(await verifyTwoFactorCode(userId, body.totpCode)))
			throw new EnableProtectionError("wrong_two_factor_code");
	}
	// Only now: behind a right password, each two-factor code tried still counts.
	await returnPasswordTry(spent);
	// It writes a key set and sends mail, so a right secret has a limit too.
	await countProvedRun("protection-enable", userId);
	const hashed = keyedCredential(body.authKey);

	const done = await db.$transaction(async (tx) => {
		const swapped = await swapCredentialHash(tx, {
			writer,
			userId,
			checked,
			hashed,
			sessions: { keep: sessionId },
			dropResetLinks: true,
		});
		if (!swapped.ok) throw new ProtectionKeysError("conflict");
		if (writer === "replace") await removeKeySet(tx, userId);
		const { version } = await applyKeyChanges(tx, userId, changes, "enable");
		await tx.eventLog.create({
			data: {
				eventType: "PASSWORD_CHANGED",
				userId,
				metadata: { reason: `protection_keys_${way.reason}` },
			},
		});
		const keys = await getKeySet(tx, userId);
		return {
			version,
			createdAt: keys?.createdAt ?? now,
			signedOut: swapped.signedOut,
		};
	});
	await sendNotice(user.email, {
		subject: emailSubject.protectionEnabled,
		body: getProtectionEnabledAlertTemplate,
		failure: "Could not send the Advanced protection notice",
	});
	return done;
}
