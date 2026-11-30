/**
 * Sealed frozen values on the device (slice-sealed-frozen-values.md, PR2).
 * Pure: no storage, no network, no sealing. Two jobs:
 *
 * - READ. `sealedFrozenOf` turns opened vault records of the frozen value
 *   entity into the Valuer's frozen map for one book, so a sealed value wins
 *   over the snapshot's and over a fresh one (budget-source.ts overlays it).
 * - WRITE SET. `collectFrozenUploads` lists the values this device made for the
 *   first time that may be sealed and sent: own rows only, never a missing
 *   value, never a key whose record is already in the vault. PR3 seals and sends it.
 *
 * Write-once (decision 5): nothing here removes or replaces a sealed value. A
 * sealed value always wins over a fresh one for its key, even if rates moved.
 *
 * The engine holds no store of opened vault records for this entity, so they
 * come in as an argument (`SealedFrozenValues`); the device's sync layer owns
 * opening them (openRecord binds each to its record id) and the id key.
 */
import {
	type FrozenValuePayload,
	type OpenedRecord,
	readFrozenValue,
} from "@retrospend/crypto";
import type {
	FreshValue,
	FrozenValue,
} from "@retrospend/domain/envelope/valuer";

/** The frozen value records a device holds, already opened. */
export interface SealedFrozenValues {
	/**
	 * The record id of a value (`frozenValueId` under the device's id key).
	 * May throw (a key the derivation refuses): that value is then missing.
	 */
	idOf(bookId: string, key: string): string;
	/** Opened records of the frozen value entity, by the record id they were opened under. */
	records: ReadonlyMap<string, OpenedRecord>;
}

const idOrNull = (sealed: SealedFrozenValues, bookId: string, key: string) => {
	try {
		return sealed.idOf(bookId, key);
	} catch {
		return null;
	}
};

/**
 * The sealed values of `bookId`, by frozen key. A record counts only when
 * all of these hold, else it is missing (fail closed, never adopted):
 * - `readFrozenValue` accepts it: well formed, and its bookId is `bookId`;
 * - the id the device derives from (bookId, the payload's key) is the id the
 *   record was opened under, so the key is the one the record was stored for.
 */
export function sealedFrozenOf(
	sealed: SealedFrozenValues,
	bookId: string,
): Map<string, FrozenValue> {
	const out = new Map<string, FrozenValue>();
	for (const [id, opened] of sealed.records) {
		const key = opened.record.key;
		if (typeof key !== "string") continue;
		const value = readFrozenValue(opened, { bookId, key });
		if (value === null || idOrNull(sealed, bookId, key) !== id) continue;
		out.set(key, { minor: value.minor, approximate: value.approximate });
	}
	return out;
}

/** One value to seal: `payload` is what `frozenValueRecord` takes, `id` the record id to send it under. */
export interface FrozenUpload {
	id: string;
	payload: FrozenValuePayload;
}

/**
 * The values to seal and send, from the fresh values of loads of `bookId`:
 * - own rows only (decision 1): a share's or a split event's value stays on
 *   the server;
 * - never a missing value: a minor that is not an integer is dropped;
 * - never a key whose record id is already in the vault, readable or not (a
 *   taken id would only conflict, and an unreadable record is not ours to replace);
 * - one entry per key, in key order (code units), so a run is deterministic.
 */
export function collectFrozenUploads(
	fresh: readonly FreshValue[],
	bookId: string,
	sealed: SealedFrozenValues,
): FrozenUpload[] {
	const byKey = new Map<string, FrozenUpload>();
	for (const f of fresh) {
		if (f.source !== "own") continue;
		if (!Number.isSafeInteger(f.minor)) continue;
		if (byKey.has(f.key)) continue;
		const id = idOrNull(sealed, bookId, f.key);
		if (id === null || sealed.records.has(id)) continue;
		byKey.set(f.key, {
			id,
			payload: {
				bookId,
				key: f.key,
				minor: f.minor,
				approximate: f.approximate,
				rateDate: f.rateDate,
			},
		});
	}
	return [...byKey.keys()]
		.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
		.map((k) => byKey.get(k) as FrozenUpload);
}
