// The one framing of a derived record id, shared by every id that is a keyed
// hash of some texts (frozen-values.ts, month-close.ts):
//
//   message = u32be(len(part)) | part   for each part in order  (UTF-8)
//   id      = base64url(BLAKE2b-256(message, key = an id key))  (43 characters)
//
// Each part carries its length, so no two tuples of parts make one message:
// ("a|b", "c") and ("a", "b|c") differ, and a tuple of three parts never equals
// one of four. A part of an id is never empty; one term of the vault's checksum
// may end with an empty one (set-sum.ts, `sealTerm`), which frames as its length
// alone. Which id key a record family uses, and which label leads its tuple,
// belong to that family's file, not here.
import { toBase64Url } from "./base64url";
import { bad } from "./errors";
import { utf8Bytes } from "./keys";
import { isBytes, KEY_BYTES, type Primitives } from "./primitives";

/** Bytes of the keyed hash an id is made from. */
export const ID_HASH_BYTES = 32;
/** Longest part accepted (a real book id or frozen key is about 100 characters). */
const MAX_TEXT_BYTES = 1024;

function lengthPrefixed(text: string, mayBeEmpty = false): Uint8Array {
	const bytes = utf8Bytes(text);
	if (bytes.length === 0 && !mayBeEmpty) bad();
	if (bytes.length > MAX_TEXT_BYTES) bad();
	const out = new Uint8Array(4 + bytes.length);
	new DataView(out.buffer).setUint32(0, bytes.length, false);
	out.set(bytes, 4);
	return out;
}

/** The id of `parts` under `idKey`. `invalid_input` for a wrong key or a part that is empty, over-long or not UTF-8. */
export const derivedId = (
	p: Primitives,
	idKey: Uint8Array,
	parts: readonly string[],
): string => toBase64Url(partsHash(p, idKey, parts));

/** The keyed hash an id is the text of. `mayEndEmpty`: the last part may be empty, which no id ever has. */
export function partsHash(
	p: Primitives,
	key: Uint8Array,
	parts: readonly string[],
	{ mayEndEmpty = false }: { mayEndEmpty?: boolean } = {},
): Uint8Array {
	if (!isBytes(key) || key.length !== KEY_BYTES) bad();
	const framed = parts.map((part, i) =>
		lengthPrefixed(part, mayEndEmpty && i === parts.length - 1),
	);
	const message = new Uint8Array(
		framed.reduce((n, part) => n + part.length, 0),
	);
	let at = 0;
	for (const part of framed) {
		message.set(part, at);
		at += part.length;
	}
	return p.blake2b(message, ID_HASH_BYTES, key);
}

/** A text the derivation accepts, so a payload that reads is one that can be named. */
export function isIdText(v: unknown): v is string {
	if (typeof v !== "string") return false;
	try {
		lengthPrefixed(v);
		return true;
	} catch {
		return false;
	}
}
