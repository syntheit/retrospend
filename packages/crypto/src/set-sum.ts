// The two checksums of a whole vault, which the head record carries so a device
// notices a record the server holds back, an old copy of one, and another
// content that was once sealed for the same version:
//
//   seals = the terms BLAKE2b-256([record id, "seal", name of its sealing])
//   sum   = the terms BLAKE2b-256([record id, version])
//
// both under the set sum key, of every record but the head, added modulo 2^256.
// A sealing is named by its nonce (format.ts, `sealName`): every record that
// opens was sealed by a device of the account with 24 random bytes of its own,
// so the name stands for the content. `seals` says whether a vault is whole;
// `sum` is asked only when it is not, and says whether every record is there.
//
// Addition does not care about order and can be undone, so an upload changes a
// sum by its own records alone: the old term off, the new one on. The terms are
// keyed and the sums are sealed, so a server can neither read them nor find a
// set of records that adds up to the same.
import { ID_HASH_BYTES, partsHash } from "./derived-ids";
import { bad } from "./errors";
import type { Primitives } from "./primitives";

/** The sum of no records. */
export const EMPTY_SUM: Uint8Array = new Uint8Array(ID_HASH_BYTES);

export const recordTerm = (
	p: Primitives,
	sumKey: Uint8Array,
	recordId: string,
	version: number,
): Uint8Array => partsHash(p, sumKey, [recordId, String(version)]);

/** 24 bytes as base64url, or none. */
const SEAL_NAME = /^([A-Za-z0-9_-]{32})?$/;

/**
 * The term of one sealing. `seal`: its name, or "" for a record the server gave
 * without bytes to read one from. That one counts too: a vault that has it is not
 * the vault without it. Never of a record the server does not have.
 */
export const sealTerm = (
	p: Primitives,
	sumKey: Uint8Array,
	recordId: string,
	seal: string,
): Uint8Array =>
	SEAL_NAME.test(seal)
		? partsHash(p, sumKey, [recordId, "seal", seal], { mayEndEmpty: true })
		: bad();

/** Little endian. `sign` -1 borrows where 1 carries. */
function combine(a: Uint8Array, b: Uint8Array, sign: 1 | -1): Uint8Array {
	const out = new Uint8Array(ID_HASH_BYTES);
	let carry = 0;
	for (let i = 0; i < ID_HASH_BYTES; i++) {
		const n = (a[i] as number) + sign * (b[i] as number) + carry;
		out[i] = n & 255;
		carry = n >> 8;
	}
	return out;
}
export const addSums = (a: Uint8Array, b: Uint8Array) => combine(a, b, 1);
export const subtractSums = (a: Uint8Array, b: Uint8Array) => combine(a, b, -1);
