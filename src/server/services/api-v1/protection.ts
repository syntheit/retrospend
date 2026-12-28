import type {
	EnableProtection,
	NewRecoveryKey,
	ProtectionRowsQuery,
	ProtectionStateDto,
	RotatePassword,
	StageProtectionRows,
	TurnProtectionOff,
	TurnProtectionOn,
} from "@retrospend/api-contract";
import { toBase64Url } from "@retrospend/crypto";
import { env } from "~/env";
import { problem } from "~/server/api/v1/errors";
import { userTransaction } from "~/server/db-tx";
import { exportRows as readRows } from "~/server/services/protection/export";
import { whatIsInTheWay } from "~/server/services/protection/in-the-way";
import { readProtectionState } from "~/server/services/protection/receipts";
import {
	dropStaged,
	stageRows as stage,
} from "~/server/services/protection/staging";
import { turnProtectionOff } from "~/server/services/protection/turn-off";
import { turnProtectionOn } from "~/server/services/protection/turn-on";
import { enableProtection } from "~/server/services/protection-keys/enable";
import { replaceRecoveryKey } from "~/server/services/protection-keys/new-recovery-key";
import { getKeySet } from "~/server/services/protection-keys/protection-keys.service";
import { releaseWraps } from "~/server/services/protection-keys/release";
import {
	beginRotation,
	rotatePassword,
} from "~/server/services/protection-keys/rotate";
import type { Caller } from "./caller";

/** v1 adapters for /me/protection; the key services do the work. */

export async function enable(caller: Caller, body: EnableProtection) {
	// Offered only where the server turned it on. Sign-in for accounts that
	// already have keys never depends on the flag (prelogin is not gated).
	if (!env.ADVANCED_PROTECTION_ENABLED) throw problem("not_implemented");
	const done = await enableProtection({
		userId: caller.principal.userId,
		sessionId: caller.principal.tokenId,
		body,
	});
	return { ...done, createdAt: done.createdAt.toISOString() };
}

/**
 * Changing the password of an account with keys. Offered only where the server
 * turned Advanced protection on, as enable is; the plain password routes keep
 * refusing a keyed account either way.
 */
export function beginPasswordRotation(caller: Caller, currentAuthKey: string) {
	if (!env.ADVANCED_PROTECTION_ENABLED) throw problem("not_implemented");
	return beginRotation({
		userId: caller.principal.userId,
		sessionId: caller.principal.tokenId,
		currentAuthKey,
	});
}

export function changeKeyedPassword(caller: Caller, body: RotatePassword) {
	if (!env.ADVANCED_PROTECTION_ENABLED) throw problem("not_implemented");
	return rotatePassword({
		userId: caller.principal.userId,
		sessionId: caller.principal.tokenId,
		body,
	});
}

/**
 * Make new key: replaces the recovery wrap and proof for a caller that proves
 * the current sign-in secret. Offered only where the server turned Advanced
 * protection on, as enable is.
 */
export function newRecoveryKey(caller: Caller, body: NewRecoveryKey) {
	if (!env.ADVANCED_PROTECTION_ENABLED) throw problem("not_implemented");
	return replaceRecoveryKey({
		userId: caller.principal.userId,
		sessionId: caller.principal.tokenId,
		body,
	});
}

/**
 * The wraps a device opens with the password, to a caller that proves the
 * sign-in secret. Which roles leave is release.ts's rule; the recovery wrap
 * is shown as its digest only.
 */
export async function openKeys(caller: Caller, authKey: string) {
	if (!env.ADVANCED_PROTECTION_ENABLED) throw problem("not_implemented");
	const released = await releaseWraps(caller.principal.userId, {
		reader: "keysOpen",
		authKey,
		sessionId: caller.principal.tokenId,
	});
	return {
		version: released.version,
		createdAt: released.createdAt.toISOString(),
		kdf: {
			salt: toBase64Url(released.kdf.salt),
			memoryKiB: released.kdf.memoryKiB,
			passes: released.kdf.passes,
		},
		publicKey: toBase64Url(released.publicKey),
		wraps: released.wraps.map((w) => ({
			id: w.id,
			role: w.role,
			targetId: w.targetId,
			wrapped: toBase64Url(w.wrapped),
		})),
		recoveryWrapDigest: released.recoveryWrapDigest
			? toBase64Url(released.recoveryWrapDigest)
			: null,
	};
}

/** Only the public parameters and the dates: no wrap leaves here. */
export async function readKeys(caller: Caller) {
	const { userId } = caller.principal;
	const keys = await userTransaction(caller.db, userId, (tx) =>
		getKeySet(tx, userId),
	);
	if (!keys) throw problem("not_found");
	return {
		createdAt: keys.createdAt.toISOString(),
		version: keys.version,
		...(keys.recoveryMadeAt && {
			recoveryKeyCreatedAt: keys.recoveryMadeAt.toISOString(),
		}),
		kdf: {
			salt: toBase64Url(keys.kdfSalt),
			memoryKiB: keys.kdfMemoryKiB,
			passes: keys.kdfPasses,
		},
	};
}

/** The state and the receipts. Not behind the flag: a phone must be able to check an OFF on any server. */
export async function readState(caller: Caller): Promise<ProtectionStateDto> {
	const { userId } = caller.principal;
	const dto = await readProtectionState(caller.db, userId);
	// Only the way on has something in it.
	return dto.state === "ON"
		? dto
		: { ...dto, blockedBy: await whatIsInTheWay(userId) };
}

/** The rows a phone seals before turning protection on. Refused once it is on: the route is not on the protected list. */
export function exportRows(caller: Caller, query: ProtectionRowsQuery) {
	if (!env.ADVANCED_PROTECTION_ENABLED) throw problem("not_implemented");
	return readRows(caller.db, caller.principal.userId, query);
}

/** Deletes the plain rows and turns protection on; `idempotencyKey` is this request's own (turn-on.ts). */
export async function turnOn(
	caller: Caller,
	body: TurnProtectionOn,
	idempotencyKey: string,
) {
	if (!env.ADVANCED_PROTECTION_ENABLED) throw problem("not_implemented");
	const { signedOut } = await turnProtectionOn({
		userId: caller.principal.userId,
		sessionId: caller.principal.tokenId,
		idempotencyKey,
		body,
	});
	return { state: "ON" as const, signedOut };
}

/** Holds opened rows until the commit of turnOff. */
export async function stageRows(caller: Caller, body: StageProtectionRows) {
	if (!env.ADVANCED_PROTECTION_ENABLED) throw problem("not_implemented");
	const done = await stage(caller.db, caller.principal.userId, body.rows);
	return { ...done, expiresAt: done.expiresAt.toISOString() };
}

export async function dropStagedRows(caller: Caller) {
	if (!env.ADVANCED_PROTECTION_ENABLED) throw problem("not_implemented");
	return { removed: await dropStaged(caller.db, caller.principal.userId) };
}

/** Writes the staged rows back and turns protection off. */
export async function turnOff(caller: Caller, body: TurnProtectionOff) {
	if (!env.ADVANCED_PROTECTION_ENABLED) throw problem("not_implemented");
	const { signedOut } = await turnProtectionOff({
		userId: caller.principal.userId,
		sessionId: caller.principal.tokenId,
		body,
	});
	return { state: "OFF" as const, signedOut };
}
