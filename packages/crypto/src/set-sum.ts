// The checksum of a whole vault, which the head record carries so a device
// notices a record the server holds back, or an old copy of one:
//
//   term = BLAKE2b-256([record id, version], key = the set sum key)
//   sum  = the terms of every record but the head, added modulo 2^256
//
// Addition does not care about order and can be undone, so an upload changes
// the sum by its own records alone: the old version's term off, the new one's
// on. The terms are keyed and the sum is sealed, so a server can neither read
// it nor find a set of records that adds up to the same.
import { ID_HASH_BYTES, partsHash } from "./derived-ids";
import type { Primitives } from "./primitives";

/** The sum of no records. */
export const EMPTY_SUM: Uint8Array = new Uint8Array(ID_HASH_BYTES);

export const recordTerm = (
	p: Primitives,
	sumKey: Uint8Array,
	recordId: string,
	version: number,
): Uint8Array => partsHash(p, sumKey, [recordId, String(version)]);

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
