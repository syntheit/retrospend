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
import type { SealedMonthCloses } from "./close-sealed";
import { distinctRecords } from "./sealed-records";

/** The frozen value records a device holds, already opened. */
export interface SealedFrozenValues {
	/**
	 * The record id of a value (`frozenValueId` under the device's id key).
	 * May throw (a key the derivation refuses): that value is then missing.
	 */
	idOf(bookId: string, key: string): string;
	/** Opened records of the frozen value entity, each with the record id it was opened under. */
	records: ReadonlyArray<{ recordId: string; opened: OpenedRecord }>;
	/**
	 * Ids of records in the vault that could not be opened (decrypt failed,
	 * unknown key id). They are not ours to replace and cannot be adopted, so
	 * their keys are never uploaded; the rows value fresh.
	 */
	present: ReadonlySet<string>;
	/**
	 * The device's sealed month closes, for a protected account (close-sealed.ts).
	 * Part of this set so that one operation reads one set: every load that
	 * takes the frozen values takes the closes' rules and links from here too.
	 * Three states, set by `withCloseSource` from the host's decision and never
	 * inferred from whether a set has loaded:
	 * - absent: the account is unprotected, the closes are the store's table;
	 * - an object: protected, the closes are these (empty when it holds none);
	 * - null: protected, but the set has not loaded (the vault is closed, no id
	 *   key yet). Nothing reads the table then: loads are unreadable and the gate
	 *   stays shut.
	 */
	monthCloses?: SealedMonthCloses | null;
}

/**
 * Where a figure path gets the device's sealed values, read when it loads the
 * book (the records change with every pull, so it is never captured).
 * `undefined` means none held: figures are then exactly the unsealed ones.
 * The one owner of this type; every path that threads a source imports it.
 */
export type SealedFrozenSource = () => SealedFrozenValues | undefined;

/**
 * The source as of now, fixed: one operation (a booking and its preview, a
 * figure read and its verdict) reads the book several times, and a pull
 * landing between two reads must not value "before" and "after" differently.
 * Each entry point that runs one operation pins the source once at its start
 * and passes the result down; the next operation pins again and sees the newer
 * records. The one owner of this rule.
 */
export const pinSealed = (
	source: SealedFrozenSource | undefined,
): SealedFrozenSource | undefined => {
	if (!source) return undefined;
	const held = source();
	return () => held;
};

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
 *   record was opened under, so the key is the one the record was stored for;
 * - no different record binds the same key (a byte-identical delivery is the
 *   same record).
 */
export function sealedFrozenOf(
	sealed: SealedFrozenValues,
	bookId: string,
): Map<string, FrozenValue> {
	const out = new Map<string, FrozenValue>();
	const twice = new Set<string>();
	// A byte-identical delivery is one record; two different records under one
	// frozen id are ambiguous and count for neither (sealed-records.ts).
	for (const { recordId, opened } of distinctRecords(sealed.records)) {
		const key = opened.record.key;
		if (typeof key !== "string") continue;
		// A payload that does not read (another version, say) leaves its row
		// valued fresh with no flag: payload versions stay readable by older apps,
		// so a newer app's record is never read wrongly, only not at all.
		const value = readFrozenValue(opened, { bookId, key });
		if (value === null || idOrNull(sealed, bookId, key) !== recordId) continue;
		if (out.has(key)) twice.add(key);
		out.set(key, { minor: value.minor, approximate: value.approximate });
	}
	for (const key of twice) out.delete(key);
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
 * - never a key whose record id is already in the vault: an opened record or
 *   one in `present` that did not open (a taken id would only conflict, and
 *   such a record is not ours to replace);
 * - one entry per key, in key order (code units), so a run is deterministic.
 */
export function collectFrozenUploads(
	fresh: readonly FreshValue[],
	bookId: string,
	sealed: SealedFrozenValues,
): FrozenUpload[] {
	const taken = new Set([
		...sealed.present,
		...sealed.records.map((r) => r.recordId),
	]);
	const byKey = new Map<string, FrozenUpload>();
	for (const f of fresh) {
		if (f.source !== "own") continue;
		if (!Number.isSafeInteger(f.minor)) continue;
		if (byKey.has(f.key)) continue;
		const id = idOrNull(sealed, bookId, f.key);
		if (id === null || taken.has(id)) continue;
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
