/**
 * The September book of the device month close tests (book-close.test.ts,
 * close-sealed.test.ts): see the header of book-close.test.ts for the numbers.
 * Test help only.
 */
import {
	monthCloseAckId,
	monthCloseId,
	monthCloseIdKey,
	type OpenedRecord,
} from "@retrospend/crypto";
import { createWebPrimitives } from "@retrospend/crypto/web";
import { bookValuationKey } from "@retrospend/domain/envelope/book-valuation-key";
import type { MonthKey } from "@retrospend/domain/envelope/types";
import type { SealedMonthCloses } from "./close-sealed";
import type { SealedFrozenSource, SealedFrozenValues } from "./frozen-sealed";
import { MemoryStore } from "./memory-store";
import {
	MONTH_CLOSE_ACK_SCHEMA_VERSION,
	MONTH_CLOSE_SCHEMA_VERSION,
	type MonthCloseRecord,
	monthCloseAckRecord,
	monthCloseRecord,
} from "./month-close-records";
import {
	expenseRow,
	movementRow,
	movementWorld,
	ZONE,
} from "./movement-test-world";
import type { TableRows } from "./port";

export const SEP = 202609;
export const OCT = 202610;
export const NOV = 202611;
export const at = (iso: string) => new Date(iso);
export const NOV_5 = at("2026-11-05T15:00:00.000Z");
export const NOV_14 = at("2026-11-14T15:00:00.000Z");

export type Rows = ReturnType<typeof movementWorld>;

/** The September book above; `over` changes the rows after they are built. */
export function world(
	over: (rows: Rows) => Partial<Rows> = () => ({}),
	extra: { expenses?: TableRows["expenses"][] } = {},
): Rows {
	const startDate = at("2026-09-05T03:00:00Z");
	const base = movementWorld({
		startedLastMonth: true,
		movements: [
			movementRow("m-sep", { month: SEP, amount: "300000" }),
			movementRow("m-oct", { month: OCT, amount: "100000" }),
		],
		expenses: [
			ars("sep-dining", "100000", "2026-09-12T15:00:00Z"),
			ars("oct-dining", "50000", "2026-10-10T15:00:00Z"),
			...(extra.expenses ?? []),
		],
	});
	const periods = base.bookPeriods.map((p) => ({ ...p, fromMonth: SEP }));
	const rows: Rows = {
		...base,
		budgetBooks: base.budgetBooks.map((b) => ({
			...b,
			startDate,
			startMonth: SEP,
		})),
		bookPeriods: periods,
		expenses: base.expenses.map((e) =>
			e.id === "start" ? { ...e, date: startDate } : e,
		),
		budgetSnapshot: base.budgetSnapshot.map((s) => ({
			...s,
			valuationKey: bookValuationKey({
				currency: "ARS",
				timeZone: ZONE,
				startDate,
				periods,
			}),
		})),
	};
	return { ...rows, ...over(rows) };
}

/** An ARS Dining row of `amount` pesos, its home amount the same. */
export function ars(id: string, amount: string, date: string) {
	return expenseRow(id, {
		currency: "ARS",
		amount,
		homeCurrency: "ARS",
		homeAmount: amount,
		date: at(date),
	});
}

export const storeOf = (rows: Rows) => new MemoryStore({ rows });

/**
 * The sealed close records of the tests (close-sealed.test.ts and the gate and
 * threading tests): real ids from the crypto package under a fixed account key,
 * and builders for opened records and the source the engine reads. The book id
 * is the movement world's.
 */
export const BOOK = "book";

export async function closeKit() {
	const p = await createWebPrimitives();
	const idKey = monthCloseIdKey(p, new Uint8Array(32).fill(9));
	const closeIdOf = (bookId: string, month: MonthKey) =>
		monthCloseId(p, idKey, bookId, month);
	const ackIdOf = (bookId: string, month: MonthKey) =>
		monthCloseAckId(p, idKey, bookId, month);
	/** A close record as a pull opens it: the payload of `record` for the book, the close mode AUTO. */
	const openedClose = (
		record: MonthCloseRecord,
		bookId = BOOK,
	): OpenedRecord => ({
		schemaVersion: MONTH_CLOSE_SCHEMA_VERSION,
		record: monthCloseRecord({
			...record,
			bookId,
			mode: "AUTO",
		}),
	});
	const openedAck = (
		month: MonthKey,
		ackRevision: number,
		acknowledgedAt = "2026-11-06T10:00:00.000Z",
		bookId = BOOK,
	): OpenedRecord => ({
		schemaVersion: MONTH_CLOSE_ACK_SCHEMA_VERSION,
		record: monthCloseAckRecord({ bookId, month, ackRevision, acknowledgedAt }),
	});
	/** Each close stored under its own derived id. */
	const closesAt = (closes: readonly MonthCloseRecord[]) =>
		closes.map((c) => ({
			recordId: closeIdOf(BOOK, c.month),
			opened: openedClose(c),
		}));
	const sealedOf = (
		o: {
			closes?: SealedMonthCloses["closes"];
			acks?: SealedMonthCloses["acks"];
			present?: string[];
		} = {},
	): SealedMonthCloses => ({
		closeIdOf,
		ackIdOf,
		closes: o.closes ?? [],
		acks: o.acks ?? [],
		present: new Set(o.present ?? []),
	});
	/**
	 * The sealed set of a protected account: no frozen values, and these
	 * closes (an empty `monthCloses` when `o` holds none).
	 */
	const setOf = (
		o: Parameters<typeof sealedOf>[0] = {},
	): SealedFrozenValues => ({
		idOf: () => {
			throw new Error("the close tests seal no frozen values");
		},
		records: [],
		present: new Set(),
		monthCloses: sealedOf(o),
	});
	const source = (
		o: Parameters<typeof sealedOf>[0] = {},
	): SealedFrozenSource => {
		const held = setOf(o);
		return () => held;
	};
	return {
		p,
		idKey,
		setOf,
		source,
		closeIdOf,
		ackIdOf,
		openedClose,
		openedAck,
		closesAt,
		sealedOf,
	};
}
