/**
 * What a key change may contain, checked before any query. The server never
 * decrypts a wrap, so this is shape only: role, target, header and length, the
 * same facts the migration's CHECKs pin (20261115200000_protection_keys), and
 * the accepted Argon2id strengths, which only the service enforces so that
 * raising them needs no migration. Sizes come from @retrospend/crypto, so a format change there fails
 * the unit test with real wraps before it fails in production.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import {
	checkArgon2Params,
	fromBase64Url,
	ID_PATTERN,
	KEY_BYTES,
	KEY_ID_HEX_PATTERN,
	PUBLIC_KEY_BYTES,
	PUBLIC_ROLES,
	PUBLIC_WRAP_BYTES,
	SALT_BYTES,
	SYMMETRIC_ROLES,
	SYMMETRIC_WRAP_BYTES,
	WRAP_SYMMETRIC,
	WRAP_TO_PUBLIC,
	WRAP_VERSION,
} from "@retrospend/crypto";
import { ProtectionKeysError } from "./errors";

export type WrapRole =
	| (typeof SYMMETRIC_ROLES)[number]
	| (typeof PUBLIC_ROLES)[number];

/** Roles whose AAD id is the user's own id (keys.ts), so the target is fixed. */
const OWN_TARGET_ROLES: readonly WrapRole[] = [
	"ak-password",
	"ak-recovery",
	"private-key",
];

const WRAP_ID =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** More than a person ever holds (collections, devices and contacts); bounds a request. */
export const MAX_CHANGES = 500;

/**
 * Every caller of `applyKeyChanges` names itself, so the list of paths that
 * write a key set is the type, and a new writer must be added here (and to the
 * test that holds one case per member) before it compiles.
 */
export const KEY_WRITERS = [
	"enable",
	"rotate",
	"recovery",
	"newRecoveryKey",
] as const;
export type KeyWriter = (typeof KEY_WRITERS)[number];

/**
 * What each writer may do. `creates`: the change makes the set (baseVersion 0)
 * rather than updating it. `recoveryProof`: the change carries a recovery
 * hash, together with the ak-recovery wrap it checks, or carries neither.
 */
const WRITER_RULES: Record<
	KeyWriter,
	{ creates: boolean; recoveryProof: boolean }
> = {
	enable: { creates: true, recoveryProof: true },
	rotate: { creates: false, recoveryProof: false },
	recovery: { creates: false, recoveryProof: false },
	newRecoveryKey: { creates: false, recoveryProof: true },
};

/** SHA-256 of the 32-byte recovery auth key: the proof is 256 bits, so no slow hash. */
export const RECOVERY_HASH_BYTES = 32;

/**
 * What the server stores of a recovery proof (the recovery auth key as the
 * client sends it, 43 characters of base64url). The one place that hashes it:
 * enable and Make new key write the result, recovery compares against it.
 */
export function hashRecoveryProof(proof: string): Uint8Array {
	const raw = fromBase64Url(proof);
	if (!raw || raw.length !== KEY_BYTES) invalid();
	return createHash("sha256").update(raw).digest();
}

/**
 * Whether `proof` is the one `stored` was made from, in constant time. A set
 * without a stored hash (made before the proof existed) matches nothing, and a
 * malformed proof or stored value is a mismatch, never an error.
 */
export function recoveryProofMatches(
	stored: Uint8Array | null | undefined,
	proof: string,
): boolean {
	if (!stored || stored.length !== RECOVERY_HASH_BYTES) return false;
	let given: Uint8Array;
	try {
		given = hashRecoveryProof(proof);
	} catch {
		return false;
	}
	return timingSafeEqual(given, stored);
}

export type KeySetParams = {
	kdfSalt: Uint8Array;
	kdfMemoryKiB: number;
	kdfPasses: number;
};
export type WrapInput = {
	/** Client-generated; the database makes one when absent. */
	id?: string;
	role: WrapRole;
	targetId: string;
	wrapped: Uint8Array;
};
export type WrapRef = Pick<WrapInput, "role" | "targetId">;
export type KeyChanges = {
	/** The version the caller read; 0 creates the key set. */
	baseVersion: number;
	/** Required (with `publicKey`) to create the set; parameters only afterwards. */
	set?: KeySetParams & { publicKey?: Uint8Array };
	/**
	 * SHA-256 of the recovery auth key (`hashRecoveryProof`). Present exactly
	 * when `put` replaces the ak-recovery wrap, so the proof and the wrap it
	 * checks never drift apart.
	 */
	recoveryHash?: Uint8Array;
	put: WrapInput[];
	remove: WrapRef[];
};

function invalid(): never {
	throw new ProtectionKeysError("invalid_input");
}

const isSymmetric = (role: string): boolean =>
	(SYMMETRIC_ROLES as readonly string[]).includes(role);
const isPublic = (role: string): boolean =>
	(PUBLIC_ROLES as readonly string[]).includes(role);

function checkRef(ref: WrapRef, userId: string): void {
	if (!isSymmetric(ref.role) && !isPublic(ref.role)) invalid();
	// A collection key is named by its key id in hex; every other target is an
	// id of the general shape.
	const targetPattern =
		ref.role === "collection-key" ? KEY_ID_HEX_PATTERN : ID_PATTERN;
	if (typeof ref.targetId !== "string" || !targetPattern.test(ref.targetId))
		invalid();
	if (OWN_TARGET_ROLES.includes(ref.role) && ref.targetId !== userId) invalid();
}

function checkWrap(wrap: WrapInput, userId: string): void {
	checkRef(wrap, userId);
	if (wrap.id !== undefined && !WRAP_ID.test(wrap.id)) invalid();
	const bytes = wrap.wrapped;
	if (!(bytes instanceof Uint8Array)) invalid();
	// The version, then which kind: symmetric or sealed to a public key.
	const symmetric = isSymmetric(wrap.role);
	if (
		bytes[0] !== WRAP_VERSION ||
		bytes[1] !== (symmetric ? WRAP_SYMMETRIC : WRAP_TO_PUBLIC)
	)
		invalid();
	if (bytes.length !== (symmetric ? SYMMETRIC_WRAP_BYTES : PUBLIC_WRAP_BYTES))
		invalid();
}

function checkParams(set: KeySetParams): void {
	if (!(set.kdfSalt instanceof Uint8Array) || set.kdfSalt.length !== SALT_BYTES)
		invalid();
	try {
		checkArgon2Params({
			memoryKiB: set.kdfMemoryKiB,
			passes: set.kdfPasses,
		});
	} catch {
		invalid();
	}
}

/**
 * Throws `invalid_input` when `writer` may not make this change: who creates
 * the set, and the recovery proof, which travels with the ak-recovery wrap it
 * checks or not at all.
 */
function checkWriter(changes: KeyChanges, writer: KeyWriter): void {
	const { baseVersion, put, remove, recoveryHash } = changes;
	// Own keys only: "constructor" or "toString" must not pass for a writer.
	if (!Object.hasOwn(WRITER_RULES, writer)) invalid();
	const rule = WRITER_RULES[writer];
	if ((baseVersion === 0) !== rule.creates) invalid();
	const replacesRecovery = put.some((wrap) => wrap.role === "ak-recovery");
	// Dropping the wrap would leave a proof that checks nothing.
	if (remove.some((ref) => ref.role === "ak-recovery")) invalid();
	if (
		recoveryHash !== undefined &&
		(!(recoveryHash instanceof Uint8Array) ||
			recoveryHash.length !== RECOVERY_HASH_BYTES)
	)
		invalid();
	if (rule.recoveryProof) {
		if (recoveryHash === undefined || !replacesRecovery) invalid();
	} else if (recoveryHash !== undefined || replacesRecovery) {
		invalid();
	}
}

/** The checks every change must pass, whoever writes it. */
export function validateKeyShape(userId: string, changes: KeyChanges): void {
	const { baseVersion, set, put, remove } = changes;
	if (!Number.isInteger(baseVersion) || baseVersion < 0) invalid();
	if (!Array.isArray(put) || !Array.isArray(remove)) invalid();
	if (put.length + remove.length > MAX_CHANGES) invalid();
	if (baseVersion === 0) {
		// Creating: the parameters and the public key, once. The app role cannot
		// update the public key later, so a later change may not name one.
		if (!set) invalid();
		const key = set.publicKey;
		if (!(key instanceof Uint8Array) || key.length !== PUBLIC_KEY_BYTES)
			invalid();
	} else {
		if (set?.publicKey !== undefined) invalid();
		// A change that changes nothing would still bump the version.
		if (!set && put.length === 0 && remove.length === 0) invalid();
	}
	if (set) checkParams(set);
	const seen = new Set<string>();
	const ids = new Set<string>();
	for (const wrap of put) {
		checkWrap(wrap, userId);
		const slot = `${wrap.role}|${wrap.targetId}`;
		if (seen.has(slot)) invalid();
		seen.add(slot);
		// A repeated id is a malformed request, not a race: conflict would
		// tell the client to re-read and send the same thing again.
		if (wrap.id !== undefined) {
			if (ids.has(wrap.id)) invalid();
			ids.add(wrap.id);
		}
	}
	for (const ref of remove) checkRef(ref, userId);
}

/** Throws `invalid_input` for anything `writer` could not store: its shape, then its rules. */
export function validateKeyChanges(
	userId: string,
	changes: KeyChanges,
	writer: KeyWriter,
): void {
	validateKeyShape(userId, changes);
	checkWriter(changes, writer);
}
