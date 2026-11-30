/**
 * Sealed month closes on the device (docs/roadmap/slice-device-month-close.md,
 * PR3). Pure: no storage, no network, no sealing. The READ side of entities 3
 * and 4 for a protected account, shaped like the frozen values' (frozen-sealed.ts):
 * the records come in already opened, as an argument, and the device's sync
 * layer owns opening them (`openRecord` binds each to its record id) and the
 * id key.
 *
 * One source per account state (plan decision 1): an unprotected device reads
 * its closes from the store's `monthCloses` table, a protected device only from
 * these records, and a path that is handed a `SealedCloseSource` never also
 * reads the table. A source that is supplied and returns undefined holds no
 * records (not loaded yet, or none): every month then reads as not closed,
 * never as "fall back to the table".
 *
 * A record counts only when all of these hold, else it is missing (fail
 * closed, never adopted):
 * - `readMonthClose` / `readMonthCloseAck` accept it: well formed, and its
 *   bookId is the book asked for;
 * - the id the device derives from (bookId, the payload's month) is the id the
 *   record was opened under, so the month is the one the record was stored for;
 * - no other record binds the same month (two would be ambiguous, so neither
 *   counts).
 */
import type { OpenedRecord } from "@retrospend/crypto";
import type { AckState } from "@retrospend/domain/envelope/month-ack";
import type { MonthKey } from "@retrospend/domain/envelope/types";
import {
	type MonthCloseRecord,
	readMonthClose,
	readMonthCloseAck,
} from "./month-close-records";

/** The close and ack records a device holds, already opened. */
export interface SealedMonthCloses {
	/** The record id of a close (`monthCloseId` under the device's id key). May throw: that month is then missing. */
	closeIdOf(bookId: string, month: MonthKey): string;
	/** The record id of a close's acknowledgement (`monthCloseAckId`). */
	ackIdOf(bookId: string, month: MonthKey): string;
	/** Opened records of the close entity, each with the record id it was opened under. */
	closes: ReadonlyArray<{ recordId: string; opened: OpenedRecord }>;
	/** Opened records of the ack entity. */
	acks: ReadonlyArray<{ recordId: string; opened: OpenedRecord }>;
	/**
	 * Ids of close or ack records in the vault that could not be opened (decrypt
	 * failed, unknown key id). They cannot be read and are not ours to replace,
	 * so a month whose close id is here is never closed again.
	 */
	present: ReadonlySet<string>;
}

/**
 * Where a path gets the device's sealed closes, read when it starts an
 * operation (the records change with every pull, so it is never captured).
 * Supplied only for a protected account. Pinned once per operation with
 * `pinSealed` (frozen-sealed.ts), the one owner of that rule.
 */
export type SealedCloseSource = () => SealedMonthCloses | undefined;

const idOrNull = (make: () => string): string | null => {
	try {
		return make();
	} catch {
		return null;
	}
};

/** The month a record says it is for, or null: the open-time check needs it before it can compare. */
const monthOf = (opened: OpenedRecord): MonthKey | null => {
	const month = opened.record.month;
	return typeof month === "number" ? month : null;
};

/**
 * Month to the one record that binds it: each record's month is the one in its
 * payload, its id is the one derived for it, and a month two records bind has
 * none.
 */
function bound<T>(
	records: SealedMonthCloses["closes"],
	idOf: (month: MonthKey) => string,
	read: (opened: OpenedRecord, month: MonthKey) => T | null,
): Map<MonthKey, T> {
	const out = new Map<MonthKey, T>();
	const twice = new Set<MonthKey>();
	for (const { recordId, opened } of records) {
		const month = monthOf(opened);
		if (month === null) continue;
		const value = read(opened, month);
		if (value === null || idOrNull(() => idOf(month)) !== recordId) continue;
		if (out.has(month)) twice.add(month);
		out.set(month, value);
	}
	for (const month of twice) out.delete(month);
	return out;
}

/** The sealed closes of `bookId`, oldest month first, as `bookMonthClose` takes them. */
export function sealedClosesOf(
	sealed: SealedMonthCloses | undefined,
	bookId: string,
): MonthCloseRecord[] {
	if (!sealed) return [];
	const closes = bound(
		sealed.closes,
		(month) => sealed.closeIdOf(bookId, month),
		(opened, month) => {
			const p = readMonthClose(opened, { bookId, month });
			if (p === null) return null;
			const { bookId: _book, mode: _mode, ...record } = p;
			return record;
		},
	);
	return [...closes.values()].sort((a, b) => a.month - b.month);
}

/** The sealed acknowledgements of `bookId`, by month. */
export function sealedAcksOf(
	sealed: SealedMonthCloses | undefined,
	bookId: string,
): Map<MonthKey, AckState> {
	if (!sealed) return new Map();
	return bound(
		sealed.acks,
		(month) => sealed.ackIdOf(bookId, month),
		(opened, month) => {
			const p = readMonthCloseAck(opened, { bookId, month });
			return p === null
				? null
				: { ackRevision: p.ackRevision, acknowledgedAt: p.acknowledgedAt };
		},
	);
}

/**
 * The months among `months` whose close is in the vault but did not open: no
 * close of ours reads for them, and a close made over a missing one would
 * rewrite a past carry from today's rules.
 */
export function unreadableCloseMonths(
	sealed: SealedMonthCloses | undefined,
	bookId: string,
	months: readonly MonthKey[],
): MonthKey[] {
	if (!sealed) return [];
	return months.filter((m) => {
		const id = idOrNull(() => sealed.closeIdOf(bookId, m));
		return id !== null && sealed.present.has(id);
	});
}
