/**
 * Sealed month closes on the device (docs/roadmap/slice-device-month-close.md,
 * PR3). Pure: no storage, no network, no sealing. The READ side of entities 3
 * and 4 for a protected account. The records come in already opened, as the
 * `monthCloses` field of the sealed set (`SealedFrozenValues`, frozen-sealed.ts),
 * so one pinned set serves a whole operation, and the device's sync layer owns
 * opening them (`openRecord` binds each to its record id) and the id key.
 *
 * One source per account state (plan decision 1): an unprotected device reads
 * its closes from the store's `monthCloses` table, a protected device only from
 * these records. Which one is the HOST's decision (`CloseSource`, applied by
 * `withCloseSource`), not something read off the set: a protected phone still
 * holds the plain rows synced before turn-on, so a set that has not loaded yet
 * must not mean "unprotected". Every load handed a set with `monthCloses` takes
 * the closes' rules and links from it (budget-source.ts), the movement gate
 * asks it whether the previous month closed, and the month close runs over it;
 * none of them also reads the table. A set that holds no closes holds an empty
 * `monthCloses`: every month then reads as not closed.
 *
 * A record counts as a close only when all of these hold, else it is missing
 * (fail closed, never adopted):
 * - `readMonthClose` / `readMonthCloseAck` accept it: well formed, and its
 *   bookId is the book asked for;
 * - the id the device derives from (bookId, the payload's month) is the id the
 *   record was opened under, so the month is the one the record was stored for;
 * - no other record binds the same month (two would be ambiguous, so neither
 *   counts).
 *
 * Missing is not always safe. A record that is there but gives no close (its
 * id is in `present`, or it opened and was refused, or it names another month
 * than its id, or two copies share its id) leaves a gap, and a pass over a gap
 * takes that month's rules from today's, rewriting a past carry.
 * `unreadableCloseMonths` finds those months and the pass refuses.
 */
import type { OpenedRecord } from "@retrospend/crypto";
import type { CloseRowCore } from "@retrospend/domain/envelope/book-source";
import { addMonths } from "@retrospend/domain/envelope/calendar";
import type { AckState } from "@retrospend/domain/envelope/month-ack";
import { monthsFrom } from "@retrospend/domain/envelope/months";
import type { MonthKey } from "@retrospend/domain/envelope/types";
import type { SealedFrozenSource, SealedFrozenValues } from "./frozen-sealed";
import {
	type MonthCloseRecord,
	readMonthClose,
	readMonthCloseAck,
} from "./month-close-records";
import { distinctRecords } from "./sealed-records";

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

/** Where the account's closes are: the host's decision from its protection state. */
export type CloseSource = "table" | "sealed";

/** What a protected account sees while no set has loaded: no frozen values, nothing sealed to read, and no closes (`null`). */
const NOT_LOADED: SealedFrozenValues = {
	idOf: () => {
		throw new Error("no sealed set has loaded");
	},
	records: [],
	present: new Set(),
	monthCloses: null,
};

/**
 * The sealed source as the host's decision makes it. The one owner of the
 * difference between the two account states; every entry point that takes a
 * sealed source applies it once, before pinning (`pinSealed`).
 * - "table" (unprotected): the source as it is, less any `monthCloses` it
 *   carries. The host's decision alone says where closes are; a set's field
 *   never changes it, so a stray field cannot make an unprotected account's
 *   table stop being read.
 * - "sealed" (protected): every read has `monthCloses`: the set's own, or, when
 *   the source is absent, returns undefined or carries none, `null` (not
 *   loaded). Loads are then unreadable and the gate stays shut; the table is
 *   never read.
 */
export function withCloseSource(
	source: SealedFrozenSource | undefined,
	closeSource: CloseSource,
): SealedFrozenSource | undefined {
	if (closeSource === "table") {
		if (!source) return undefined;
		return () => {
			const set = source();
			if (!set || set.monthCloses === undefined) return set;
			const { monthCloses: _ignored, ...rest } = set;
			return rest;
		};
	}
	return () => {
		const set = source?.();
		if (!set) return NOT_LOADED;
		return set.monthCloses ? set : { ...set, monthCloses: null };
	};
}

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
	for (const { recordId, opened } of distinctRecords(records)) {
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

const readClose = (
	sealed: SealedMonthCloses,
	bookId: string,
): Map<MonthKey, MonthCloseRecord> =>
	bound(
		sealed.closes,
		(month) => sealed.closeIdOf(bookId, month),
		(opened, month) => {
			const p = readMonthClose(opened, { bookId, month });
			if (p === null) return null;
			const { bookId: _book, mode: _mode, ...record } = p;
			return record;
		},
	);

/** The sealed closes of `bookId`, oldest month first, as `bookMonthClose` takes them. */
export function sealedClosesOf(
	sealed: SealedMonthCloses | undefined,
	bookId: string,
): MonthCloseRecord[] {
	if (!sealed) return [];
	return [...readClose(sealed, bookId).values()].sort(
		(a, b) => a.month - b.month,
	);
}

/**
 * A sealed close as the loader reads a closed month: its rules and links. A
 * device keeps no checkpoint, so every pass runs from the book's start. The one
 * mapping, for the loads over the sealed set and the month close.
 */
export const closeRowOf = (c: MonthCloseRecord): CloseRowCore => ({
	month: c.month,
	summary: c.summary,
	checkpoint: null,
});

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
 * A book is not longer than this many months: how far a close's id is looked
 * for. Only walked when a close is already known not to have opened.
 */
const MAX_BOOK_MONTHS = 600;

/**
 * The months that make a book's sealed closes unfit to run over, found the one
 * way for every reader (the loads in budget-source.ts and the month close in
 * book-close.ts), over `startMonth` to `startMonth + MAX_BOOK_MONTHS`. Two
 * kinds, and for both a pass would take that month's rules from today's and
 * rewrite a past carry:
 * - a hole: a month from the book's start up to the newest readable close that
 *   has no readable close. The server closes every month from the start with no
 *   holes, so a close missing below the newest one was withheld or lost;
 * - an unreadable record: a close record in the vault that gives no single
 *   readable close. Its id is in `present`, or a record sits under the month's
 *   id and is refused (another schema version, a payload that is not canonical,
 *   another book), names another month than the id, or shares the id with a
 *   different record. A byte-identical delivery of one record is not one.
 * A month after the newest close with no record at all is not here: it is
 * simply not closed yet.
 *
 * Holes cost no hashes. Unreadable records are found by deriving each month's
 * id, a hash per month, which is only done when something is wrong: nothing in
 * `present` and every record binding one month of the book is the common case.
 */
export function closeGapMonths(
	sealed: SealedMonthCloses | undefined,
	bookId: string,
	startMonth: MonthKey,
): MonthKey[] {
	if (!sealed) return [];
	const range = {
		from: startMonth,
		to: addMonths(startMonth, MAX_BOOK_MONTHS),
	};
	const readable = readClose(sealed, bookId);
	const records = distinctRecords(sealed.closes);
	const gaps = new Set<MonthKey>();
	const newest = Math.max(
		Number.NEGATIVE_INFINITY,
		...[...readable.keys()].filter((m) => m <= range.to),
	);
	if (Number.isFinite(newest))
		for (const month of monthsFrom(range.from, newest))
			if (!readable.has(month)) gaps.add(month);
	if (sealed.present.size > 0 || readable.size !== records.length)
		for (const month of monthsFrom(range.from, range.to)) {
			const id = idOrNull(() => sealed.closeIdOf(bookId, month));
			if (id === null) continue;
			if (sealed.present.has(id)) {
				gaps.add(month);
				continue;
			}
			const under = records.filter((r) => r.recordId === id);
			const only = under[0];
			if (
				under.length > 0 &&
				(under.length !== 1 ||
					only === undefined ||
					readMonthClose(only.opened, { bookId, month }) === null)
			)
				gaps.add(month);
		}
	return [...gaps].sort((a, b) => a - b);
}
