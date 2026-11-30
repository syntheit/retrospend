/**
 * Sealed month closes on the device (close-sealed.ts), and the month close
 * reading them (book-close.ts). The September book of book-close.test.ts:
 * Dining Left 20,000,000 at the end of September, carried; October assigns
 * 10,000,000 and spends 5,000,000, so October's carry-in is 20,000,000 and
 * its Left 25,000,000. The close at Nov 5 closes both.
 */
import { beforeAll, describe, expect, it } from "vitest";
import {
	type BookCloseRequest,
	bookMonthClose,
	CloseUnreadable,
} from "./book-close";
import {
	BOOK,
	closeKit,
	NOV_5,
	NOV_14,
	OCT,
	SEP,
	storeOf,
	world,
} from "./book-close-test-world";
import {
	sealedAcksOf,
	sealedClosesOf,
	unreadableCloseMonths,
} from "./close-sealed";
import { pinSealed } from "./frozen-sealed";
import type { MonthCloseRecord } from "./month-close-records";
import { USER } from "./movement-test-world";

let kit: Awaited<ReturnType<typeof closeKit>>;
let closes: MonthCloseRecord[];
beforeAll(async () => {
	kit = await closeKit();
	closes = (await pass()).firstCloses;
});

const base = (store = storeOf(world())) => ({
	store,
	userId: USER,
	at: NOV_5,
	changeId: "chg-1",
	marks: [],
	lateEntries: () => 0,
});
type Source = Pick<BookCloseRequest, "closes" | "sealedCloses">;
const pass = (over: Partial<ReturnType<typeof base>> & Partial<Source> = {}) =>
	bookMonthClose({
		...base(),
		closes: [],
		...over,
	} as BookCloseRequest);
const dining = (r: MonthCloseRecord) =>
	r.summary.envelopes.find((e) => e.id === "dining");
const sealOf = (o: Parameters<typeof kit.sealedOf>[0]) => () => kit.sealedOf(o);

describe("sealedClosesOf", () => {
	it("reads the closes stored under their ids, oldest month first", () => {
		const out = sealedClosesOf(
			kit.sealedOf({ closes: [...kit.closesAt(closes)].reverse() }),
			BOOK,
		);
		expect(out).toEqual(closes);
		expect(out.map((c) => c.month)).toEqual([SEP, OCT]);
	});

	it("holds nothing when it holds nothing", () => {
		expect(sealedClosesOf(undefined, BOOK)).toEqual([]);
		expect(sealedClosesOf(kit.sealedOf(), BOOK)).toEqual([]);
	});

	it("a close stored under another month's id is missing", () => {
		const [sep, oct] = kit.closesAt(closes) as [
			{ recordId: string; opened: never },
			{ recordId: string; opened: never },
		];
		// September's payload under October's id, and the other way round.
		const swapped = [
			{ recordId: oct.recordId, opened: sep.opened },
			{ recordId: sep.recordId, opened: oct.opened },
		];
		expect(sealedClosesOf(kit.sealedOf({ closes: swapped }), BOOK)).toEqual([]);
		// One swapped, one right: only the right one counts.
		expect(
			sealedClosesOf(
				kit.sealedOf({
					closes: [{ recordId: oct.recordId, opened: sep.opened }, sep],
				}),
				BOOK,
			).map((c) => c.month),
		).toEqual([SEP]);
	});

	it("a close stored under an id of another book, or of no month, is missing", () => {
		const [sep] = closes as [MonthCloseRecord];
		const foreign = {
			recordId: kit.closeIdOf("other-book", SEP),
			opened: kit.openedClose(sep, "other-book"),
		};
		expect(sealedClosesOf(kit.sealedOf({ closes: [foreign] }), BOOK)).toEqual(
			[],
		);
		// The other book's record under this book's id for the month: payload names another book.
		expect(
			sealedClosesOf(
				kit.sealedOf({
					closes: [
						{ recordId: kit.closeIdOf(BOOK, SEP), opened: foreign.opened },
					],
				}),
				BOOK,
			),
		).toEqual([]);
		expect(
			sealedClosesOf(
				kit.sealedOf({
					closes: [{ recordId: "not-an-id", opened: kit.openedClose(sep) }],
				}),
				BOOK,
			),
		).toEqual([]);
	});

	it("a payload that does not read, or names no month, is missing", () => {
		const [sep] = closes as [MonthCloseRecord];
		const id = kit.closeIdOf(BOOK, SEP);
		const good = kit.openedClose(sep);
		for (const opened of [
			{ ...good, schemaVersion: 2 },
			{ ...good, record: { ...good.record, revision: 0 } },
			{ ...good, record: { ...good.record, month: "202609" } },
			{ ...good, record: { ...good.record, extra: 1 } },
		])
			expect(
				sealedClosesOf(
					kit.sealedOf({ closes: [{ recordId: id, opened }] }),
					BOOK,
				),
			).toEqual([]);
	});

	it("two records binding one month leave neither", () => {
		const [sep] = closes as [MonthCloseRecord];
		const id = kit.closeIdOf(BOOK, SEP);
		const twice = [
			{ recordId: id, opened: kit.openedClose(sep) },
			{ recordId: id, opened: kit.openedClose({ ...sep, revision: 2 }) },
		];
		expect(sealedClosesOf(kit.sealedOf({ closes: twice }), BOOK)).toEqual([]);
	});

	it("an id the device cannot derive leaves the record missing", () => {
		const [sep] = closes as [MonthCloseRecord];
		const sealed = {
			...kit.sealedOf({ closes: kit.closesAt([sep]) }),
			closeIdOf: () => {
				throw new Error("no id key");
			},
		};
		expect(sealedClosesOf(sealed, BOOK)).toEqual([]);
	});
});

describe("sealedAcksOf", () => {
	it("reads the acks stored under their ids", () => {
		const acks = [
			{ recordId: kit.ackIdOf(BOOK, SEP), opened: kit.openedAck(SEP, 1) },
			{
				recordId: kit.ackIdOf(BOOK, OCT),
				opened: kit.openedAck(OCT, 2, "2026-11-07T10:00:00.000Z"),
			},
		];
		expect([...sealedAcksOf(kit.sealedOf({ acks }), BOOK)]).toEqual([
			[SEP, { ackRevision: 1, acknowledgedAt: "2026-11-06T10:00:00.000Z" }],
			[OCT, { ackRevision: 2, acknowledgedAt: "2026-11-07T10:00:00.000Z" }],
		]);
		expect(sealedAcksOf(undefined, BOOK).size).toBe(0);
	});

	it("an ack under another month's or a close's id, or of another book, is missing", () => {
		const under = (recordId: string, opened = kit.openedAck(SEP, 1)) =>
			sealedAcksOf(kit.sealedOf({ acks: [{ recordId, opened }] }), BOOK).size;
		expect(under(kit.ackIdOf(BOOK, SEP))).toBe(1);
		expect(under(kit.ackIdOf(BOOK, OCT))).toBe(0);
		// The close's id is not the ack's.
		expect(under(kit.closeIdOf(BOOK, SEP))).toBe(0);
		expect(
			under(kit.ackIdOf(BOOK, SEP), kit.openedAck(SEP, 1, undefined, "other")),
		).toBe(0);
	});
});

describe("unreadableCloseMonths", () => {
	it("names the months whose close is in the vault but did not open", () => {
		const sealed = kit.sealedOf({
			present: [kit.closeIdOf(BOOK, OCT), "someone-elses"],
		});
		expect(unreadableCloseMonths(sealed, BOOK, [SEP, OCT])).toEqual([OCT]);
		expect(unreadableCloseMonths(undefined, BOOK, [SEP, OCT])).toEqual([]);
		// An ack that did not open is not a close that did not.
		expect(
			unreadableCloseMonths(
				kit.sealedOf({ present: [kit.ackIdOf(BOOK, OCT)] }),
				BOOK,
				[OCT],
			),
		).toEqual([]);
	});
});

describe("the month close over sealed closes", () => {
	it("makes the same closes from the sealed records as from the closes handed in", async () => {
		const handed = await pass({ closes: [closes[0] as MonthCloseRecord] });
		const sealed = await pass({
			closes: undefined,
			sealedCloses: sealOf({
				closes: kit.closesAt([closes[0] as MonthCloseRecord]),
			}),
		});
		expect(sealed).toEqual(handed);
		// October closes over September's sealed rules: carry-in 20,000,000, Left 25,000,000.
		expect(sealed.firstCloses.map((c) => c.month)).toEqual([OCT]);
		expect(dining(sealed.firstCloses[0] as MonthCloseRecord)).toMatchObject({
			carryIn: 20_000_000,
			left: 25_000_000,
		});
	});

	it("closes nothing already sealed, and never before the newest sealed close", async () => {
		const out = await pass({
			closes: undefined,
			at: NOV_14,
			sealedCloses: sealOf({ closes: kit.closesAt(closes) }),
		});
		expect(out.firstCloses).toEqual([]);
		// Only October sealed: September is before it and is not closed again.
		const later = await pass({
			closes: undefined,
			sealedCloses: sealOf({
				closes: kit.closesAt([closes[1] as MonthCloseRecord]),
			}),
		});
		expect(later.firstCloses).toEqual([]);
	});

	it("a source that holds nothing closes every due month from the book's start", async () => {
		const out = await pass({
			closes: undefined,
			sealedCloses: () => undefined,
		});
		expect(out.firstCloses).toEqual(closes);
	});

	it("reads the source once per pass", async () => {
		let reads = 0;
		await pass({
			closes: undefined,
			sealedCloses: () => {
				reads += 1;
				return kit.sealedOf({ closes: kit.closesAt(closes) });
			},
		});
		expect(reads).toBe(1);
	});

	it("refuses when a close in the vault did not open", async () => {
		const sep = kit.closesAt([closes[0] as MonthCloseRecord]);
		await expect(
			pass({
				closes: undefined,
				sealedCloses: sealOf({
					closes: sep,
					present: [kit.closeIdOf(BOOK, OCT)],
				}),
			}),
		).rejects.toMatchObject({ name: "CloseUnreadable", months: [OCT] });
		await expect(
			pass({
				closes: undefined,
				sealedCloses: sealOf({ present: [kit.closeIdOf(BOOK, SEP)] }),
			}),
		).rejects.toBeInstanceOf(CloseUnreadable);
	});

	it("an unreadable close of a month the book has not reached does not refuse", async () => {
		const out = await pass({
			closes: undefined,
			sealedCloses: sealOf({ present: [kit.closeIdOf(BOOK, 202701)] }),
		});
		expect(out.firstCloses).toEqual(closes);
	});

	it("takes the closes from the sealed records and ignores the store's table", async () => {
		const rows = world();
		rows.monthCloses = closes.map((c) => ({
			id: `row-${c.month}`,
			bookId: BOOK,
			month: c.month,
			summary: c.summary,
		}));
		const out = await bookMonthClose({
			...base(storeOf(rows)),
			sealedCloses: () => undefined,
		});
		expect(out.firstCloses.map((c) => c.month)).toEqual([SEP, OCT]);
	});

	it("pinSealed pins a close source once, as it does a frozen value source", () => {
		let reads = 0;
		const pinned = pinSealed(() => {
			reads += 1;
			return kit.sealedOf();
		});
		expect(pinned?.()).toBe(pinned?.());
		expect(reads).toBe(1);
		expect(pinSealed(undefined)).toBeUndefined();
	});
});
