/**
 * Sealed month closes on the device (close-sealed.ts), and the month close
 * reading them (book-close.ts). The September book of book-close.test.ts:
 * Dining Left 20,000,000 at the end of September, carried; October assigns
 * 10,000,000 and spends 5,000,000, so October's carry-in is 20,000,000 and
 * its Left 25,000,000. The close at Nov 5 closes both.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { type BookCloseRequest, bookMonthClose } from "./book-close";
import {
	BOOK,
	closeKit,
	NOV,
	NOV_5,
	NOV_14,
	OCT,
	SEP,
	storeOf,
	world,
} from "./book-close-test-world";
import {
	closeGapMonths,
	sealedAcksOf,
	sealedClosesOf,
	withCloseSource,
} from "./close-sealed";
import type { SealedFrozenSource } from "./frozen-sealed";
import type { MonthCloseRecord } from "./month-close-records";
import { deviceMovementState } from "./movement-snapshot";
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
const pass = (
	over: Partial<ReturnType<typeof base>> &
		Pick<BookCloseRequest, "closes" | "sealed" | "closeSource"> = {},
) =>
	bookMonthClose({
		...base(),
		...over,
	} as BookCloseRequest);
const dining = (r: MonthCloseRecord) =>
	r.summary.envelopes.find((e) => e.id === "dining");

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

	it("a byte-identical delivery of one record is one record, not a gap", () => {
		const [sep] = kit.closesAt(closes) as [{ recordId: string; opened: never }];
		const dup = [sep, { ...sep }, sep];
		expect(sealedClosesOf(kit.sealedOf({ closes: dup }), BOOK)).toEqual([
			closes[0],
		]);
		// Key order inside the payload is not a difference either.
		const reordered = {
			recordId: sep.recordId,
			opened: {
				...(sep.opened as { schemaVersion: number }),
				record: Object.fromEntries(
					Object.entries(
						(sep.opened as { record: Record<string, unknown> }).record,
					).reverse(),
				),
			},
		};
		expect(
			sealedClosesOf(kit.sealedOf({ closes: [sep, reordered as never] }), BOOK),
		).toEqual([closes[0]]);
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

describe("closeGapMonths", () => {
	const under = (month: number, opened = kit.openedClose(closeOf(month))) => ({
		recordId: kit.closeIdOf(BOOK, month),
		opened,
	});
	const closeOf = (month: number) =>
		closes.find((c) => c.month === month) as MonthCloseRecord;
	const gaps = (o: Parameters<typeof kit.sealedOf>[0]) =>
		closeGapMonths(kit.sealedOf(o), BOOK, SEP);

	it("names the months whose close is in the vault but did not open", () => {
		expect(
			gaps({ present: [kit.closeIdOf(BOOK, OCT), "someone-elses"] }),
		).toEqual([OCT]);
		expect(closeGapMonths(undefined, BOOK, SEP)).toEqual([]);
		// An ack that did not open is not a close that did not.
		expect(gaps({ present: [kit.ackIdOf(BOOK, OCT)] })).toEqual([]);
	});

	it("names a month whose record opened but was refused: another schema version or a payload that is not canonical", () => {
		const good = kit.openedClose(closeOf(OCT));
		expect(
			gaps({
				closes: [under(SEP), under(OCT, { ...good, schemaVersion: 2 })],
			}),
		).toEqual([OCT]);
		expect(
			gaps({
				closes: [under(OCT, { ...good, record: { ...good.record, extra: 1 } })],
			}),
		).toEqual([OCT]);
	});

	it("names a month whose record names another month than its id", () => {
		// September's payload under October's id: the id commits to October.
		expect(
			gaps({
				closes: [under(SEP), under(OCT, kit.openedClose(closeOf(SEP)))],
			}),
		).toEqual([OCT]);
	});

	it("names nothing for a byte-identical delivery of one record", () => {
		const copy = under(OCT);
		expect(gaps({ closes: [under(SEP), copy, { ...copy }, copy] })).toEqual([]);
	});

	it("names a month two different records of which share the id", () => {
		const copy = under(OCT);
		const revised = under(
			OCT,
			kit.openedClose({ ...closeOf(OCT), revision: 2 }),
		);
		expect(gaps({ closes: [under(SEP), copy, revised] })).toEqual([OCT]);
	});

	it("names nothing for months with one good record, or none", () => {
		expect(gaps({ closes: kit.closesAt(closes) })).toEqual([]);
		expect(gaps({})).toEqual([]);
		// A record of another book or of a month outside the range is not a gap of this one.
		const elsewhere = {
			recordId: kit.closeIdOf("other-book", OCT),
			opened: kit.openedClose(closeOf(OCT), "other-book"),
		};
		expect(gaps({ closes: [...kit.closesAt(closes), elsewhere] })).toEqual([]);
	});

	it("names a hole: a month below the newest readable close that has none", () => {
		// September withheld, October present.
		expect(gaps({ closes: [under(OCT)] })).toEqual([SEP]);
		// Only September, or both: nothing is below the newest that is missing.
		expect(gaps({ closes: [under(SEP)] })).toEqual([]);
		// A hole in the middle of three.
		const nov = {
			...closeOf(OCT),
			month: NOV,
			summary: { ...closeOf(OCT).summary, month: NOV },
			checkpoint: null,
		};
		expect(
			gaps({
				closes: [under(SEP), under(NOV, kit.openedClose(nov))],
			}),
		).toEqual([OCT]);
	});

	it("names an unreadable record of any month in the book's range, even one not reached yet: loads and the close share one range", () => {
		expect(gaps({ present: [kit.closeIdOf(BOOK, 202701)] })).toEqual([202701]);
	});
});

describe("the month close over sealed closes", () => {
	const sealedPass = (over: Parameters<typeof pass>[0] = {}) =>
		pass({ closeSource: "sealed", ...over });
	const sepOnly = () => kit.closesAt([closes[0] as MonthCloseRecord]);

	it("makes the same closes from the sealed set as from the closes handed in", async () => {
		const handed = await pass({ closes: [closes[0] as MonthCloseRecord] });
		const sealed = await sealedPass({
			sealed: kit.source({ closes: sepOnly() }),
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
		const out = await sealedPass({
			at: NOV_14,
			sealed: kit.source({ closes: kit.closesAt(closes) }),
		});
		expect(out.firstCloses).toEqual([]);
	});

	it("refuses when a month below the newest sealed close has none: a withheld close is not re-closed from today's rules", async () => {
		// Only October sealed: September is a hole below it.
		await expect(
			sealedPass({
				sealed: kit.source({
					closes: kit.closesAt([closes[1] as MonthCloseRecord]),
				}),
			}),
		).rejects.toMatchObject({ name: "CloseUnreadable", months: [SEP] });
	});

	it("does not revise October from today's rules when September is withheld", async () => {
		// Reproduced: Dining is switched to RETURN today. With September withheld the
		// loader would take September's rule from today's, so October's carry-in is 0
		// instead of the stored 20,000,000 and its Left 5,000,000 instead of 25,000,000.
		const rows = world();
		rows.envelopes = rows.envelopes.map((e) =>
			e.id === "dining" ? { ...e, leftoverRule: "RETURN" } : e,
		);
		const out = await sealedPass({
			...base(storeOf(rows)),
			at: NOV_14,
			sealed: kit.source({
				closes: kit.closesAt([closes[1] as MonthCloseRecord]),
			}),
		}).catch((e: unknown) => e);
		expect(out).toMatchObject({ name: "CloseUnreadable", months: [SEP] });
		// With September present the stored closes are the rules and nothing is revised
		// because of today's switch.
		const both = await sealedPass({
			...base(storeOf(rows)),
			at: NOV_14,
			sealed: kit.source({ closes: kit.closesAt(closes) }),
		});
		expect(both.updates).toEqual([]);
	});

	it("the loads refuse a future unreadable close, as the close does", async () => {
		await expect(
			deviceMovementState(
				storeOf(world()),
				USER,
				NOV_5,
				kit.source({
					closes: kit.closesAt(closes),
					present: [kit.closeIdOf(BOOK, 202701)],
				}),
			),
		).rejects.toMatchObject({ name: "BudgetUnreadable" });
	});

	it("the loads refuse the same hole", async () => {
		const state = deviceMovementState(
			storeOf(world()),
			USER,
			NOV_5,
			kit.source({ closes: kit.closesAt([closes[1] as MonthCloseRecord]) }),
		);
		await expect(state).rejects.toMatchObject({ name: "BudgetUnreadable" });
		// With both closes the same load reads.
		expect(
			await deviceMovementState(
				storeOf(world()),
				USER,
				NOV_5,
				kit.source({ closes: kit.closesAt(closes) }),
			),
		).not.toBeNull();
	});

	it("a set that holds no closes closes every due month from the book's start", async () => {
		const out = await sealedPass({ sealed: kit.source() });
		expect(out.firstCloses).toEqual(closes);
	});

	it("reads the source once per pass", async () => {
		let reads = 0;
		await sealedPass({
			sealed: () => {
				reads += 1;
				return kit.setOf({ closes: kit.closesAt(closes) });
			},
		});
		expect(reads).toBe(1);
	});

	it("refuses when a close in the vault did not open", async () => {
		await expect(
			sealedPass({
				sealed: kit.source({
					closes: sepOnly(),
					present: [kit.closeIdOf(BOOK, OCT)],
				}),
			}),
		).rejects.toMatchObject({ name: "CloseUnreadable", months: [OCT] });
		await expect(
			sealedPass({
				sealed: kit.source({ present: [kit.closeIdOf(BOOK, SEP)] }),
			}),
		).rejects.toMatchObject({ name: "CloseUnreadable", months: [SEP] });
	});

	it("refuses when a close opened but gives no single close, as it would a gap: the pass never closes over it", async () => {
		const sep = kit.closesAt([closes[0] as MonthCloseRecord]);
		const oct = kit.closesAt([closes[1] as MonthCloseRecord])[0] as {
			recordId: string;
			opened: ReturnType<typeof kit.openedClose>;
		};
		const refused = async (octRecords: (typeof oct)[]) =>
			sealedPass({
				sealed: kit.source({ closes: [...sep, ...octRecords] }),
			}).catch((e: unknown) => e);
		// A newer app's schema version the reader does not know.
		expect(
			await refused([{ ...oct, opened: { ...oct.opened, schemaVersion: 2 } }]),
		).toMatchObject({
			name: "CloseUnreadable",
			months: [OCT],
		});
		// A payload for another month than its id.
		expect(
			await refused([
				{ ...oct, opened: kit.openedClose(closes[0] as MonthCloseRecord) },
			]),
		).toMatchObject({ name: "CloseUnreadable", months: [OCT] });
		// Two copies of one month.
		expect(
			await refused([
				oct,
				{
					...oct,
					opened: kit.openedClose({
						...(closes[1] as MonthCloseRecord),
						revision: 2,
					}),
				},
			]),
		).toMatchObject({ name: "CloseUnreadable", months: [OCT] });
		// The same record delivered twice is one record.
		expect(
			(await refused([oct, oct])) as { firstCloses: unknown[] },
		).toMatchObject({
			firstCloses: [],
		});
		// With one good copy there is no gap.
		expect((await refused([oct])) as { firstCloses: unknown[] }).toMatchObject({
			firstCloses: [],
		});
	});

	it("an unreadable close of a month the book has not reached refuses too, as the loads do", async () => {
		await expect(
			sealedPass({
				sealed: kit.source({ present: [kit.closeIdOf(BOOK, 202701)] }),
			}),
		).rejects.toMatchObject({ name: "CloseUnreadable", months: [202701] });
	});

	it("takes the closes from the sealed set and ignores the store's table", async () => {
		const rows = world();
		rows.monthCloses = closes.map((c) => ({
			id: `row-${c.month}`,
			bookId: BOOK,
			month: c.month,
			summary: c.summary,
		}));
		const out = await bookMonthClose({
			...base(storeOf(rows)),
			closeSource: "sealed",
			sealed: kit.source(),
		});
		expect(out.firstCloses.map((c) => c.month)).toEqual([SEP, OCT]);
	});

	it("refuses closes handed in beside the sealed source", async () => {
		await expect(
			pass({ closeSource: "sealed", sealed: kit.source(), closes: [] }),
		).rejects.toBeInstanceOf(TypeError);
	});

	it("an unprotected pass (table) ignores a sealed set's closes and uses the ones handed in", async () => {
		const out = await pass({
			sealed: kit.source({ closes: kit.closesAt(closes) }),
			closes: [closes[0] as MonthCloseRecord],
		});
		// October is closed, from the handed-in September; the set's own October is not read.
		expect(out.firstCloses.map((c) => c.month)).toEqual([OCT]);
	});

	it("a protected pass whose set has not loaded is unreadable, never a close over nothing or over handed-in closes", async () => {
		for (const sealed of [
			undefined,
			() => undefined,
			// A loaded set that carries no closes at all (frozen values only).
			(() => {
				const { monthCloses: _none, ...plain } = kit.setOf();
				return () => plain;
			})(),
		])
			await expect(
				pass({ closeSource: "sealed", sealed }),
			).rejects.toMatchObject({ name: "BudgetUnreadable" });
	});
});
describe("withCloseSource", () => {
	const none: SealedFrozenSource = () => undefined;
	const loaded = () => kit.setOf({ closes: kit.closesAt(closes) });
	const read = (source: SealedFrozenSource | undefined) => source?.();

	it("sealed: the set's own closes when it has them", () => {
		const set = loaded();
		expect(read(withCloseSource(() => set, "sealed"))?.monthCloses).toBe(
			set.monthCloses,
		);
	});

	it("sealed: null (not loaded) when there is no source, it returns undefined, or its set carries none", () => {
		const { monthCloses: _none, ...plain } = loaded();
		for (const source of [undefined, none, () => plain])
			expect(read(withCloseSource(source, "sealed"))?.monthCloses).toBeNull();
		// A set that carried frozen values keeps them.
		expect(read(withCloseSource(() => plain, "sealed"))?.records).toEqual(
			plain.records,
		);
	});

	it("table: the source as it is, less any monthCloses", () => {
		expect(withCloseSource(undefined, "table")).toBeUndefined();
		expect(read(withCloseSource(none, "table"))).toBeUndefined();
		const set = loaded();
		const out = read(withCloseSource(() => set, "table"));
		expect(out).toBeDefined();
		expect(out && "monthCloses" in out).toBe(false);
		// A set with no closes is passed through untouched.
		const { monthCloses: _none, ...plain } = set;
		expect(read(withCloseSource(() => plain, "table"))).toBe(plain);
	});
});
