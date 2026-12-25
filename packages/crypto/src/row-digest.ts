// The digest that proves two sides hold the same rows: the server's plain rows
// and what the phone sealed (turning protection on), and what the phone sends
// back and what the server stored (turning it off). One owner, so both sides
// print a row the same way:
//
//   print  = base64url(BLAKE2b-256(ASCII canonicalJson([key, row])))
//   digest = base64url(BLAKE2b-256(ASCII of the prints, sorted, joined by "\n"))
//
// `key` is the record's name (its table, then its primary key) and `row` its
// wire form (api-contract row-wire.ts). Prints are sorted by code unit, so the
// order rows were read in does not matter, and a row that is there twice, not
// at all or in another table changes the digest. A print can be made while a
// row is sealed and kept, so the digest needs no second pass over the rows.
//
// It is not a secret and not a signature: it only finds a difference.
import { toBase64Url } from "./base64url";
import { canonicalJson, type Json } from "./format";
import type { Primitives } from "./primitives";

const DIGEST_BYTES = 32;

/** Bytes of a text canonicalJson and base64url make: ASCII only. */
function asciiBytes(text: string): Uint8Array {
	const out = new Uint8Array(text.length);
	for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
	return out;
}

/** The print of one row, 43 characters. */
export function rowPrint(
	p: Primitives,
	key: readonly string[],
	row: { [column: string]: Json },
): string {
	return toBase64Url(
		p.blake2b(asciiBytes(canonicalJson([[...key], row])), DIGEST_BYTES),
	);
}

/** The digest of a set of prints, 43 characters. */
export function rowsDigest(p: Primitives, prints: Iterable<string>): string {
	return toBase64Url(
		p.blake2b(asciiBytes([...prints].sort().join("\n")), DIGEST_BYTES),
	);
}
