// The receipt of a protection period that was turned off on purpose.
//
// Turning protection on makes a random secret, the period, which every head
// record of that vault carries sealed. Only this account's devices ever know
// it, so whoever can name a tag under it has opened that vault:
//
//   tag = base64url(BLAKE2b-256(message, key = the period's 32 bytes))
//   message = the parts [user id, purpose, head version, digest of `knows`],
//             framed as in derived-ids.ts; the version is written in decimal
//             digits, the digest is base64url(BLAKE2b-256(the text's bytes))
//
// The purpose is "turned-off" when every record any device had confirmed was
// handed back, and "turned-off-incomplete" when the person turned it off
// without some that were lost. One is never the tag of the other, nor of
// anything else ever hashed under the same secret.
//
// The phone that turns protection off leaves {head, tag, knows} with the server.
// `knows` says which uploads it knew of, as a counter per writer, so a phone
// that still holds the period can tell whether that includes all it knew itself
// (packages/device-sync, period.ts). It is sealed, and always as long:
//
//   knows = base64url(nonce (24) | XChaCha20-Poly1305 of 1024 bytes and its tag)
//   key   = BLAKE2b-256(the part ["receipt-knows"], key = the period's 32 bytes)
//   data  = "rs.receipt-knows|" and the user id
//   bytes = u16be(length) | canonical JSON {writer: count} | zeros
//
// Nothing here needs an account key: a phone whose session ended, or an account
// whose keys were reset since, can still read it.
import { fromBase64Url, toBase64Url } from "./base64url";
import { derivedId, partsHash } from "./derived-ids";
import { bad } from "./errors";
import { canonicalJson, ID_PATTERN } from "./format";
import { utf8Bytes } from "./keys";
import {
	KEY_BYTES,
	NONCE_BYTES,
	type Primitives,
	TAG_BYTES,
} from "./primitives";

export const PERIOD_BYTES = KEY_BYTES;
const PURPOSES = ["turned-off", "turned-off-incomplete"] as const;
export type ReceiptPurpose = (typeof PURPOSES)[number];

/** Uploads per writer, by its name. */
export type KnownUploads = Readonly<Record<string, number>>;
const KNOWS = "receipt-knows";
const ROOM_BYTES = 1024;
/** Length of every `knows`, in characters. */
export const RECEIPT_KNOWS_CHARS = Math.ceil(
	((NONCE_BYTES + ROOM_BYTES + TAG_BYTES) * 4) / 3,
);

/** The tag of the period that ended at `head`. `invalid_input` for a wrong secret, an empty user id, a version no vault gives, an empty `knows` or an unknown purpose. */
export function receiptTag(
	p: Primitives,
	period: Uint8Array,
	userId: string,
	{ head, knows }: { head: number; knows: string },
	purpose: ReceiptPurpose = "turned-off",
): string {
	if (!Number.isSafeInteger(head) || head < 1 || knows === "") bad();
	if (!PURPOSES.includes(purpose)) bad();
	const digest = toBase64Url(p.blake2b(utf8Bytes(knows), 32));
	return derivedId(p, period, [userId, purpose, String(head), digest]);
}

const knowsKey = (p: Primitives, period: Uint8Array) =>
	partsHash(p, period, [KNOWS]);
const knowsData = (userId: string) =>
	ID_PATTERN.test(userId) ? `rs.${KNOWS}|${userId}` : bad();

/** `invalid_input` for more writers than fit, or a count that is none. */
export function sealKnownUploads(
	p: Primitives,
	period: Uint8Array,
	userId: string,
	known: KnownUploads,
): string {
	if (!isKnown(known)) bad();
	const json = canonicalJson(known);
	if (json.length > ROOM_BYTES - 2) bad();
	const plain = new Uint8Array(ROOM_BYTES);
	plain[0] = json.length >> 8;
	plain[1] = json.length & 255;
	for (let i = 0; i < json.length; i++) plain[2 + i] = json.charCodeAt(i);
	const nonce = p.randomBytes(NONCE_BYTES);
	const key = knowsKey(p, period);
	const sealed = p.aeadEncrypt(key, nonce, plain, knowsData(userId));
	const out = new Uint8Array(NONCE_BYTES + sealed.length);
	out.set(nonce);
	out.set(sealed, NONCE_BYTES);
	return toBase64Url(out);
}

/** What `knows` says, or null for one that was not sealed for this period and user, or says nothing readable. */
export function openKnownUploads(
	p: Primitives,
	period: Uint8Array,
	userId: string,
	knows: string,
): KnownUploads | null {
	try {
		if (knows.length !== RECEIPT_KNOWS_CHARS) return null;
		const bytes = fromBase64Url(knows);
		if (!bytes) return null;
		const plain = p.aeadDecrypt(
			knowsKey(p, period),
			bytes.subarray(0, NONCE_BYTES),
			bytes.subarray(NONCE_BYTES),
			knowsData(userId),
		);
		const length = ((plain[0] as number) << 8) | (plain[1] as number);
		const text = String.fromCharCode(...plain.subarray(2, 2 + length));
		const known: unknown = JSON.parse(text);
		return isKnown(known) ? known : null;
	} catch {
		return null;
	}
}

function isKnown(value: unknown): value is KnownUploads {
	if (value === null || typeof value !== "object" || Array.isArray(value))
		return false;
	return Object.values(value).every((n) => Number.isSafeInteger(n) && n >= 1);
}
