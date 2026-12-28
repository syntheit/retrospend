// The key hierarchy for Advanced protection (spike section 4.4). Everything
// here is a pure function of its inputs plus the injected primitives; nothing
// stores, sends or logs a key. Errors are CryptoError with fixed text.
//
//   password --Argon2id(salt, params)--> master key (MK, never stored)
//   MK --kdf "rs.mk.v1" id 1--> auth key   (sent to better-auth as the password)
//   MK --kdf "rs.mk.v1" id 2--> password wrapping key
//   recovery key (RK, 32 random bytes) --kdf "rs.rk.v1" id 1--> recovery wrapping key
//   RK --kdf "rs.rk.v1" id 2--> recovery auth key (the proof for recovery; the
//       server keeps only its SHA-256)
//   account key (AK, 32 random bytes) is wrapped by the password wrapping key,
//       the recovery wrapping key, and (sealed to a public key) each device
//       and trusted contact
//   AK wraps the account private key and every collection key
//   collection key: 32 random bytes plus a random 16-byte keyId (RecordKey in
//       format.ts), one per collection and key version
//
// KDF contexts are 8 ASCII characters, ids stay below 2^31 (the native build
// refuses more). "rs.ak.v1" holds the keys derived from AK (one id each, below).
//
// Wrapped key formats (raw bytes; callers encode with toBase64Url):
//   symmetric  01 01 | nonce (24) | AEAD(wrapping key, plaintext = the 32-byte key)
//   to public  01 02 | sealed box (plaintext = key | BLAKE2b-16 of the AAD text)
//   AAD text   "rs.wrap.v1|<first two bytes as hex>|<role>|<id>"
// The AAD binds what a key is for (role) and which one it is (id: the user id
// for AK and the private key, the keyId in hex for a collection key, the
// device or contact id for those). The server can store, withhold and replay
// wraps but cannot present one as another role or id. A sealed box has no
// sender, so anyone can seal to a public key: the binding stops swaps of
// genuine wraps, and trust in the public key itself comes from comparing
// fingerprintPhrase out of band.
//
// Public-key wraps (ak-device, ak-contact) are not in the production entry:
// see public-wraps.ts for why and for the requirement K4 must meet first.
//
// Recovery key text: 32 bytes then the 4-bit version 1 make 260 bits, written
// as 52 symbols of the Crockford base32 alphabet 0123456789ABCDEFGHJKMNPQRSTVWXYZ
// (most significant bit first), then two check symbols, 54 in all, shown as
// nine groups of six joined by "-". With the symbols as elements of GF(32)
// (polynomial x^5 + x^2 + 1, a = x), check 1 is the sum of the data symbols and
// check 2 is the sum of a^i * d_i (i from 0). Every single wrong symbol and
// every swap of two adjacent different symbols is caught: a change of one
// symbol moves check 1 (or is a check symbol itself), a swap leaves check 1 and
// moves check 2 by (x+y)*a^i*(1+a), or breaks the equal-to-check-1 test at the
// last data symbol and the first check. Input is read case-insensitively,
// ignoring spaces and "-", with O read as 0 and I and L as 1 (Crockford).
import { bad, failed } from "./errors";
import { ID_PATTERN, KEY_ID_BYTES, type RecordKey } from "./format";
import { toHex } from "./hex";
import {
	type Argon2Params,
	type BoxKeyPair,
	isBytes,
	KEY_BYTES,
	NONCE_BYTES,
	type Primitives,
	SALT_BYTES,
	SEAL_OVERHEAD_BYTES,
	TAG_BYTES,
} from "./primitives";

export const ARGON2_DEFAULT: Argon2Params = { memoryKiB: 64 * 1024, passes: 3 };
/**
 * Every strength a client derives with and the server stores. A list and not a
 * range: a server that could name a weaker one would get a cheaper guess at the
 * password, and a stronger one could stall a phone. Raising the strength adds
 * the new one here first, and drops the old one a release later.
 */
export const ARGON2_ACCEPTED: readonly Argon2Params[] = [ARGON2_DEFAULT];

// KDF context rule: a new label is "rs." + a short purpose + ".v" + a number
// (8 characters in all, like the ones below), and a label is never reused for
// another purpose or key. Existing labels are fixed by the vectors.
export const CONTEXT_MASTER = "rs.mk.v1";
export const CONTEXT_RECOVERY = "rs.rk.v1";
export const CONTEXT_ACCOUNT = "rs.ak.v1";
export const SUBKEY_AUTH = 1;
export const SUBKEY_PASSWORD_WRAP = 2;
export const SUBKEY_RECOVERY_WRAP = 1;
export const SUBKEY_RECOVERY_AUTH = 2;
/** The key that names frozen values (frozen-values.ts); the id is never reused for another key. */
export const SUBKEY_FROZEN_VALUE_ID = 1;
/** The key that names month closes, acks and plan funding records (month-close.ts); never reused for another key. */
export const SUBKEY_MONTH_CLOSE_ID = 2;
/** The key that names full rows and the head record (device-sync records.ts); never reused for another key. */
export const SUBKEY_ROW_ID = 3;
/** The key of the checksum of the whole vault (set-sum.ts); never reused for another key. */
export const SUBKEY_SET_SUM = 4;

export const SYMMETRIC_ROLES = [
	"ak-password",
	"ak-recovery",
	"collection-key",
	"private-key",
] as const;
export const PUBLIC_ROLES = ["ak-device", "ak-contact"] as const;
export type SymmetricRole = (typeof SYMMETRIC_ROLES)[number];
export type PublicRole = (typeof PUBLIC_ROLES)[number];

export const WRAP_VERSION = 1;
export const WRAP_SYMMETRIC = 1;
export const WRAP_TO_PUBLIC = 2;
/** The two bytes every wrap starts with: version, then which kind it is. */
export const WRAP_HEADER_BYTES = 2;
/** The hash of the AAD text sealed beside the key in a public-key wrap. */
export const WRAP_BINDING_BYTES = 16;
/** Exact size of a symmetric wrap: header, nonce, the 32-byte key, tag. */
export const SYMMETRIC_WRAP_BYTES =
	WRAP_HEADER_BYTES + NONCE_BYTES + KEY_BYTES + TAG_BYTES;
/** Exact size of a public-key wrap: header, then a sealed key plus binding. */
export const PUBLIC_WRAP_BYTES =
	WRAP_HEADER_BYTES + KEY_BYTES + WRAP_BINDING_BYTES + SEAL_OVERHEAD_BYTES;

/** Throws `invalid_input` unless the parameters are one of `ARGON2_ACCEPTED`. */
export function checkArgon2Params(params: Argon2Params): Argon2Params {
	if (
		!ARGON2_ACCEPTED.some(
			(one) =>
				one.memoryKiB === params.memoryKiB && one.passes === params.passes,
		)
	) {
		bad();
	}
	return params;
}

/**
 * UTF-8 without TextEncoder so every runtime gives the same bytes; `invalid_input`
 * for a lone surrogate. The one encoder: a password and the frozen value id both use it.
 */
export function utf8Bytes(text: string): Uint8Array {
	if (typeof text !== "string") bad();
	const buffer = new Uint8Array(text.length * 3);
	let n = 0;
	for (const ch of text) {
		const c = ch.codePointAt(0) as number;
		if (c >= 0xd800 && c <= 0xdfff) bad();
		if (c < 0x80) buffer[n++] = c;
		else if (c < 0x800) {
			buffer[n++] = 0xc0 | (c >> 6);
			buffer[n++] = 0x80 | (c & 63);
		} else if (c < 0x10000) {
			buffer[n++] = 0xe0 | (c >> 12);
			buffer[n++] = 0x80 | ((c >> 6) & 63);
			buffer[n++] = 0x80 | (c & 63);
		} else {
			buffer[n++] = 0xf0 | (c >> 18);
			buffer[n++] = 0x80 | ((c >> 12) & 63);
			buffer[n++] = 0x80 | ((c >> 6) & 63);
			buffer[n++] = 0x80 | (c & 63);
		}
	}
	const out = buffer.slice(0, n);
	buffer.fill(0);
	return out;
}

/** NFKC, then UTF-8. */
const passwordText = (password: string): string =>
	typeof password === "string" ? password.normalize("NFKC") : bad();
const passwordBytes = (password: string): Uint8Array =>
	utf8Bytes(passwordText(password));

/** Whether two typed passwords are one: exactly when they derive the same key under one salt. */
export const isSamePassword = (a: string, b: string): boolean =>
	passwordText(a) === passwordText(b);

/**
 * The master key. `params` come from the server with the salt, so they are
 * checked first: a hostile server must not be able to make the auth key (and
 * so the password) cheap to guess.
 */
export function deriveMasterKey(
	p: Primitives,
	password: string,
	salt: Uint8Array,
	params: Argon2Params,
): Uint8Array {
	if (!isBytes(salt) || salt.length !== SALT_BYTES) bad();
	checkArgon2Params(params);
	const bytes = passwordBytes(password);
	try {
		return p.argon2id(bytes, salt, params);
	} finally {
		p.wipe(bytes);
	}
}

/**
 * The key that names frozen values: the same on every device that holds the
 * account key. It derives from AK, so a future AK rotation must re-key the
 * frozen value ids (or carry the old id key): otherwise every sealed value
 * reads as missing and is valued again at today's rate.
 */
export function frozenValueIdKey(
	p: Primitives,
	accountKey: Uint8Array,
): Uint8Array {
	if (!isBytes(accountKey) || accountKey.length !== KEY_BYTES) bad();
	return p.kdfDerive(accountKey, SUBKEY_FROZEN_VALUE_ID, CONTEXT_ACCOUNT);
}

/**
 * The key that names month closes, their acknowledgements and the plan funding
 * records: the same on every device that holds the account key, and not the
 * frozen value key (a different subkey id), so a frozen value id and a close
 * id can never be related. One key for the whole family; each id kind leads
 * its tuple with its own label (month-close.ts), so the kinds stay apart. It
 * derives from AK, so a future AK rotation must re-key these ids (or carry the
 * old id key): otherwise every sealed close reads as missing, the device
 * closes the months again from today's rules, and its first-close insert
 * conflicts with every record already in the vault.
 */
export function monthCloseIdKey(
	p: Primitives,
	accountKey: Uint8Array,
): Uint8Array {
	if (!isBytes(accountKey) || accountKey.length !== KEY_BYTES) bad();
	return p.kdfDerive(accountKey, SUBKEY_MONTH_CLOSE_ID, CONTEXT_ACCOUNT);
}

/**
 * The key that names full rows and the head record: the same on every device
 * that holds the account key, and not the key of any other family. It derives
 * from AK, so a future AK rotation must carry the old id key: otherwise every
 * row would be uploaded again under a new id beside its old record.
 */
export function rowIdKey(p: Primitives, accountKey: Uint8Array): Uint8Array {
	if (!isBytes(accountKey) || accountKey.length !== KEY_BYTES) bad();
	return p.kdfDerive(accountKey, SUBKEY_ROW_ID, CONTEXT_ACCOUNT);
}

/**
 * The key of the vault's checksum (set-sum.ts), the same on every device that
 * holds the account key. A future AK rotation must write the head record again
 * with a sum under the new key.
 */
export function setSumKey(p: Primitives, accountKey: Uint8Array): Uint8Array {
	if (!isBytes(accountKey) || accountKey.length !== KEY_BYTES) bad();
	return p.kdfDerive(accountKey, SUBKEY_SET_SUM, CONTEXT_ACCOUNT);
}

export function masterSubkeys(p: Primitives, masterKey: Uint8Array) {
	return {
		authKey: p.kdfDerive(masterKey, SUBKEY_AUTH, CONTEXT_MASTER),
		wrapKey: p.kdfDerive(masterKey, SUBKEY_PASSWORD_WRAP, CONTEXT_MASTER),
	};
}

export const generateAccountKey = (p: Primitives): Uint8Array =>
	p.randomBytes(KEY_BYTES);
export const generateRecoveryKey = generateAccountKey;
export const generateCollectionKey = (p: Primitives): RecordKey => ({
	keyId: p.randomBytes(KEY_ID_BYTES),
	key: p.randomBytes(KEY_BYTES),
});
/** Both keys a recovery key gives: the one that opens ak-recovery, and the proof the server stores a hash of. */
export function recoverySubkeys(p: Primitives, recoveryKey: Uint8Array) {
	if (!isBytes(recoveryKey) || recoveryKey.length !== KEY_BYTES) bad();
	return {
		wrapKey: p.kdfDerive(recoveryKey, SUBKEY_RECOVERY_WRAP, CONTEXT_RECOVERY),
		authKey: p.kdfDerive(recoveryKey, SUBKEY_RECOVERY_AUTH, CONTEXT_RECOVERY),
	};
}

// Wrapping.

export const wrapAad = (alg: number, role: string, id: string): string => {
	if (typeof id !== "string" || !ID_PATTERN.test(id)) bad();
	return `rs.wrap.v1|${toHex(Uint8Array.of(WRAP_VERSION, alg))}|${role}|${id}`;
};
export const ascii = (text: string): Uint8Array =>
	Uint8Array.from(text, (ch) => ch.charCodeAt(0));
export const oneOf = <T extends string>(list: readonly T[], role: string): T =>
	list.includes(role as T) ? (role as T) : bad();

/** Seals with a caller-chosen nonce, for vectors only (not in the index). */
export function wrapKeyWithNonce(
	p: Primitives,
	wrappingKey: Uint8Array,
	role: SymmetricRole,
	id: string,
	key: Uint8Array,
	nonce: Uint8Array,
): Uint8Array {
	if (!isBytes(key) || key.length !== KEY_BYTES) bad();
	const aad = wrapAad(WRAP_SYMMETRIC, oneOf(SYMMETRIC_ROLES, role), id);
	const encrypted = p.aeadEncrypt(wrappingKey, nonce, key, aad);
	const out = new Uint8Array(
		WRAP_HEADER_BYTES + NONCE_BYTES + encrypted.length,
	);
	out.set([WRAP_VERSION, WRAP_SYMMETRIC]);
	out.set(nonce, WRAP_HEADER_BYTES);
	out.set(encrypted, WRAP_HEADER_BYTES + NONCE_BYTES);
	return out;
}

export const wrapKey = (
	p: Primitives,
	wrappingKey: Uint8Array,
	role: SymmetricRole,
	id: string,
	key: Uint8Array,
) =>
	wrapKeyWithNonce(p, wrappingKey, role, id, key, p.randomBytes(NONCE_BYTES));

/**
 * `invalid_input` for a version or algorithm this build does not know,
 * `decrypt_failed` for a wrong key, role or id or any changed byte.
 */
export function unwrapKey(
	p: Primitives,
	wrappingKey: Uint8Array,
	role: SymmetricRole,
	id: string,
	wrapped: Uint8Array,
): Uint8Array {
	const aad = wrapAad(WRAP_SYMMETRIC, oneOf(SYMMETRIC_ROLES, role), id);
	if (!isBytes(wrapped)) bad();
	if (wrapped.length < WRAP_HEADER_BYTES) failed();
	if (wrapped[0] !== WRAP_VERSION || wrapped[1] !== WRAP_SYMMETRIC) bad();
	// Before the cipher, so a wrong size never reaches it (a size guard).
	if (wrapped.length !== SYMMETRIC_WRAP_BYTES) failed();
	return p.aeadDecrypt(
		wrappingKey,
		wrapped.slice(WRAP_HEADER_BYTES, WRAP_HEADER_BYTES + NONCE_BYTES),
		wrapped.subarray(WRAP_HEADER_BYTES + NONCE_BYTES),
		aad,
	);
}

/** Bytes of `recoveryWrapDigest`: BLAKE2b with a 256-bit output. */
export const RECOVERY_WRAP_DIGEST_BYTES = 32;

/**
 * What a device compares to know the server holds the ak-recovery wrap it
 * sent: BLAKE2b-256 (libsodium `crypto_generichash`, no key) of the stored
 * wrap bytes. The server computes it from what it stores and a client from
 * what it made, so both sides use this one function. It is not a secret and
 * proves nothing about who made the wrap: a server that holds the wrap can
 * compute it. It only shows that the stored bytes are the sent bytes.
 */
export function recoveryWrapDigest(
	p: Primitives,
	wrapped: Uint8Array,
): Uint8Array {
	if (!isBytes(wrapped) || wrapped.length !== SYMMETRIC_WRAP_BYTES) bad();
	return p.blake2b(wrapped, RECOVERY_WRAP_DIGEST_BYTES);
}

/**
 * True if the private key opens what the public key seals. Run after
 * unwrapping the account private key beside the stored public key: a server
 * that swapped the public key is caught here (the fingerprint phrase covers
 * the rest).
 */
export function keyPairMatches(p: Primitives, pair: BoxKeyPair): boolean {
	const probe = p.randomBytes(KEY_BYTES);
	try {
		const opened = p.sealOpen(
			p.seal(probe, pair.publicKey),
			pair.publicKey,
			pair.privateKey,
		);
		const same = opened.every((byte, i) => byte === probe[i]);
		p.wipe(opened);
		return same;
	} catch {
		return false;
	} finally {
		p.wipe(probe);
	}
}

// Recovery key text.

/** The Crockford base32 alphabet: recovery key text and the phone reset code. */
export const CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const RK_VERSION = 1;
const RK_DATA_SYMBOLS = 52;
const RK_GROUP = 6;
/** Nine groups of six: 54 symbols. */
export const RECOVERY_GROUPS = (RK_DATA_SYMBOLS + 2) / RK_GROUP;

const mulAlpha = (v: number) => ((v << 1) ^ (v & 16 ? 0x25 : 0)) & 31;

function checkSymbols(data: readonly number[]): [number, number] {
	let sum = 0;
	let weighted = 0;
	for (let i = data.length - 1; i >= 0; i--) {
		sum ^= data[i] as number;
		weighted = mulAlpha(weighted) ^ (data[i] as number);
	}
	return [sum, weighted];
}

export function encodeRecoveryKey(key: Uint8Array): string {
	if (!isBytes(key) || key.length !== KEY_BYTES) bad();
	const symbols: number[] = [];
	let acc = 0;
	let held = 0;
	const feed = (value: number, bits: number) => {
		acc = (acc << bits) | value;
		held += bits;
		while (held >= 5) {
			held -= 5;
			symbols.push((acc >> held) & 31);
		}
		acc &= (1 << held) - 1;
	};
	for (const byte of key) feed(byte, 8);
	feed(RK_VERSION, 4);
	symbols.push(...checkSymbols(symbols));
	const text = symbols.map((s) => CROCKFORD_ALPHABET.charAt(s)).join("");
	return text.match(new RegExp(`.{${RK_GROUP}}`, "g"))?.join("-") ?? bad();
}

/** The nine groups of the key's text, in order. */
export const recoveryGroups = (key: Uint8Array): string[] =>
	encodeRecoveryKey(key).split("-");

/**
 * The one way typed recovery text (or one group of it) is read: upper case,
 * no spaces or hyphens, O as 0 and I and L as 1 (Crockford). `invalid_input`
 * for a character that is not printable ASCII or whitespace. It checks no
 * length and no alphabet: parse and group matching do.
 */
export function normalizeRecoveryText(text: string): string {
	if (typeof text !== "string" || !/^[\t\n\r\x20-\x7e]*$/.test(text)) bad();
	return text
		.toUpperCase()
		.replace(/[\s-]/g, "")
		.replace(/O/g, "0")
		.replace(/[IL]/g, "1");
}

/** The reset code mailed for the phone's recovery: 8 Crockford characters (40 bits). The server makes it and the phone reads it. */
export const RESET_CODE_LENGTH = 8;

/**
 * A typed reset code in its stored shape (case, spaces, hyphens and the
 * Crockford look-alikes are the recovery key's reading rule), or null for
 * anything that cannot be a code. The one reading, for the server's redeem and
 * the phone's code field. The server still counts a null as a wrong try, so
 * the phone refuses it before sending.
 */
export function readResetCode(text: string): string | null {
	let clean: string;
	try {
		clean = normalizeRecoveryText(text);
	} catch {
		return null;
	}
	if (clean.length !== RESET_CODE_LENGTH) return null;
	return [...clean].every((ch) => CROCKFORD_ALPHABET.includes(ch))
		? clean
		: null;
}

/** `invalid_input` for a wrong length, a stray character, a typo or an unknown version. */
export function parseRecoveryKey(text: string): Uint8Array {
	const clean = normalizeRecoveryText(text);
	if (clean.length !== RK_DATA_SYMBOLS + 2) bad();
	const symbols = [...clean].map((ch) => CROCKFORD_ALPHABET.indexOf(ch));
	if (symbols.includes(-1)) bad();
	const data = symbols.slice(0, RK_DATA_SYMBOLS);
	const [sum, weighted] = checkSymbols(data);
	if (
		sum !== symbols[RK_DATA_SYMBOLS] ||
		weighted !== symbols[RK_DATA_SYMBOLS + 1]
	) {
		bad();
	}
	const out = new Uint8Array(KEY_BYTES);
	let acc = 0;
	let held = 0;
	let n = 0;
	for (const s of data) {
		acc = (acc << 5) | s;
		held += 5;
		if (held >= 8 && n < KEY_BYTES) {
			held -= 8;
			out[n++] = (acc >> held) & 255;
			acc &= (1 << held) - 1;
		}
	}
	if (acc !== RK_VERSION) bad();
	return out;
}

// Fingerprint phrase.

const CONSONANTS = "bdfghjklmnprstvz";
const VOWELS = "aiou";

/** Proquints (Wilkerson 2009): 16 bits as consonant, vowel, consonant, vowel, consonant. */
export function encodeProquint(bytes: Uint8Array): string[] {
	if (!isBytes(bytes) || bytes.length === 0 || bytes.length % 2 !== 0) bad();
	const words: string[] = [];
	for (let i = 0; i < bytes.length; i += 2) {
		const w = ((bytes[i] as number) << 8) | (bytes[i + 1] as number);
		words.push(
			CONSONANTS.charAt(w >> 12) +
				VOWELS.charAt((w >> 10) & 3) +
				CONSONANTS.charAt((w >> 6) & 15) +
				VOWELS.charAt((w >> 4) & 3) +
				CONSONANTS.charAt(w & 15),
		);
	}
	return words;
}

/**
 * Six pronounceable words (96 bits) that two people compare aloud to confirm
 * they hold the same public key (or, for device approval, the same pair of
 * keys, passed in an order both sides agree on). It is the first 12 bytes of
 * BLAKE2b with a 16-byte output over "rs.fp.v1" and the keys in order.
 */
export function fingerprintPhrase(
	p: Primitives,
	publicKeys: Uint8Array[],
): string {
	if (!Array.isArray(publicKeys) || publicKeys.length === 0) bad();
	const label = ascii("rs.fp.v1");
	const message = new Uint8Array(label.length + publicKeys.length * KEY_BYTES);
	message.set(label);
	publicKeys.forEach((key, i) => {
		if (!isBytes(key) || key.length !== KEY_BYTES) bad();
		message.set(key, label.length + i * KEY_BYTES);
	});
	return encodeProquint(p.blake2b(message, 16).subarray(0, 12)).join(" ");
}
