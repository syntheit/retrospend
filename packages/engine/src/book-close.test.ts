/**
 * The device month close (PR2 of docs/roadmap/slice-device-month-close.md),
 * hand-derived in ARS minor units (centavos). Buenos Aires, the month starts
 * on the 5th, blue is 1,500 per USD.
 *
 * Book, started September 5, ARS rows with their home amount set:
 *   Sep  start money 1,000,000.00 (100,000,000). Dining assigned 300,000.00
 *        (30,000,000), spent 100,000.00 on Sep 12 (10,000,000).
 *        Dining Left 20,000,000, carried.
 *   Oct  Dining assigned 100,000.00 (10,000,000), spent 50,000.00 on Oct 10
 *        (5,000,000). Dining carry-in 20,000,000, Left 25,000,000.
 *   Nov  (today) Dining carry-in 25,000,000, spent 30,000.00 on Nov 6 and 10
 *        USD at ARS 14,500.00 on Nov 7 (4,450,000).
 * September is Sep 5 to Oct 4, October Oct 5 to Nov 4; October's late window
 * ends Nov 11, September's Oct 11.
 *
 * "Nov 5" is the first pass (it closes September and October); "Nov 14" is a
 * later one, after October's window. Times are ISO UTC; Buenos Aires is 3
 * hours behind, so none of them changes a day.
 */
import { bookValuationKey } from "@retrospend/domain/envelope/book-valuation-key";
import { describe, expect, it, vi } from "vitest";
import {
	type BookCloseRequest,
	bookMonthClose,
	CloseNeedsStablePeople,
	CloseNotSettled,
	type MonthClosePass,
	type MonthCloseRecord,
} from "./book-close";
import type { PendingEntry } from "./device/pending";
import { readOverlaid } from "./device/pending";
import { type ExpenseRow, withoutText } from "./expenses";
import { MemoryStore } from "./memory-store";
import {
	expenseRow,
	movementRow,
	movementWorld,
	USER,
	ZONE,
} from "./movement-test-world";
import type { TableRows } from "./port";

const SEP = 202609;
const OCT = 202610;
const NOV = 202611;
const at = (iso: string) => new Date(iso);
const NOV_5 = at("2026-11-05T15:00:00.000Z");
const NOV_14 = at("2026-11-14T15:00:00.000Z");

type Rows = ReturnType<typeof movementWorld>;

/** The September book above; `over` changes the rows after they are built. */
function world(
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
function ars(id: string, amount: string, date: string) {
	return expenseRow(id, {
		currency: "ARS",
		amount,
		homeCurrency: "ARS",
		homeAmount: amount,
		date: at(date),
	});
}

const storeOf = (rows: Rows) => new MemoryStore({ rows });

const put = (store: MemoryStore, ...rows: TableRows["expenses"][]) =>
	store.transaction((tx) => {
		for (const r of rows) tx.put("expenses", r);
	});

function request(
	store: MemoryStore,
	over: Partial<BookCloseRequest> = {},
): BookCloseRequest {
	return {
		store,
		userId: USER,
		at: NOV_5,
		changeId: "chg-1",
		closes: [],
		marks: [],
		lateEntries: () => 0,
		...over,
	};
}

const dining = (r: MonthCloseRecord) =>
	r.summary.envelopes.find((e) => e.id === "dining");

/** The sealed closes a pass produced, as the next pass reads them. */
const sealed = (pass: MonthClosePass, prior: MonthCloseRecord[] = []) => {
	const byMonth = new Map(prior.map((c) => [c.month, c]));
	for (const c of pass.firstCloses) byMonth.set(c.month, c);
	for (const u of pass.updates) byMonth.set(u.close.month, u.close);
	return [...byMonth.values()].sort((a, b) => a.month - b.month);
};

/** A store closed on Nov 5: September and October sealed. */
async function closedStore(rows: Rows = world()) {
	const store = storeOf(rows);
	const first = await bookMonthClose(request(store));
	return { store, closes: sealed(first), first };
}

const mark = (changedAt: string, fromMonth = OCT) => ({ fromMonth, changedAt });

describe("the first close", () => {
	it("closes September and October with every field a sealed close carries", async () => {
		const { first } = await closedStore();
		expect(first.firstCloses.map((c) => c.month)).toEqual([SEP, OCT]);
		const [sep, oct] = first.firstCloses as [
			MonthCloseRecord,
			MonthCloseRecord,
		];
		for (const c of [sep, oct])
			expect(c).toMatchObject({
				closedAt: "2026-11-05T15:00:00.000Z",
				revision: 1,
				recalc: null,
				lateEntries: 0,
				marksThrough: null,
			});
		expect(sep.summary).toMatchObject({
			month: SEP,
			currency: "ARS",
			moneyIn: 100_000_000,
			assigned: 30_000_000,
			overspent: 0,
			returned: 0,
			held: [],
		});
		expect(dining(sep)).toEqual({
			id: "dining",
			carryIn: 0,
			assigned: 30_000_000,
			activity: -10_000_000,
			left: 20_000_000,
			rule: "CARRY",
			sweepToId: null,
			carried: 20_000_000,
			returned: 0,
			swept: 0,
			overspent: 0,
		});
		expect(oct.summary).toMatchObject({
			moneyIn: 0,
			assigned: 10_000_000,
		});
		expect(dining(oct)).toMatchObject({
			carryIn: 20_000_000,
			assigned: 10_000_000,
			activity: -5_000_000,
			left: 25_000_000,
		});
		// The checkpoint at the end of each month: what carries on, the running totals, the print.
		expect(sep.checkpoint).toMatchObject({
			v: 1,
			month: SEP,
			carry: { dining: 20_000_000 },
			totals: { moneyIn: 100_000_000, assigned: 30_000_000 },
			missingRates: [],
			approximate: [],
		});
		expect(oct.checkpoint).toMatchObject({
			month: OCT,
			carry: { dining: 25_000_000 },
			totals: { moneyIn: 100_000_000, assigned: 40_000_000 },
		});
		// The print is the domain's sha256 (43 base64url characters), made once per month.
		expect(sep.checkpoint?.print).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(oct.checkpoint?.print).not.toBe(sep.checkpoint?.print);
		expect(first.updates).toEqual([]);
		// An Income book funds nothing.
		expect(first.funding).toBeNull();
	});

	it("a second pass over the same rows and the closes it made changes nothing", async () => {
		const { store, closes } = await closedStore();
		const again = await bookMonthClose(request(store, { at: NOV_14, closes }));
		expect(again).toEqual({ firstCloses: [], updates: [], funding: null });
	});

	it("never closes a month at or before the newest sealed close", async () => {
		const store = storeOf(world());
		// Only October is sealed (a turn-on that sealed no earlier close): September stays as it is.
		const { closes } = await closedStore();
		const october = closes.filter((c) => c.month === OCT);
		const pass = await bookMonthClose(request(store, { closes: october }));
		expect(pass.firstCloses).toEqual([]);
	});

	it("closes only the months after the newest sealed one", async () => {
		const { closes } = await closedStore();
		const store = storeOf(world());
		const september = closes.filter((c) => c.month === SEP);
		const pass = await bookMonthClose(request(store, { closes: september }));
		expect(pass.firstCloses.map((c) => c.month)).toEqual([OCT]);
		// October is closed from the same rules and rows as in the first pass.
		expect(pass.firstCloses[0]?.summary).toEqual(closes[1]?.summary);
	});
});

describe("a change to a closed month", () => {
	// Oct 20, ARS 10,000.00 more at Dining (1,000,000): October Left 24,000,000.
	const lateRow = ars("oct-late", "10000", "2026-10-20T15:00:00Z");

	it("made inside the window (Nov 8) and read after it (Nov 14) updates October in place", async () => {
		const { store, closes } = await closedStore();
		await put(store, lateRow);
		const lateEntries = vi.fn(() => 1);
		const pass = await bookMonthClose(
			request(store, {
				at: NOV_14,
				closes,
				marks: [mark("2026-11-08T15:00:00.000Z")],
				lateEntries,
			}),
		);
		expect(pass.firstCloses).toEqual([]);
		expect(pass.updates).toHaveLength(1);
		const [u] = pass.updates;
		expect(u?.kind).toBe("late");
		expect(u?.close).toMatchObject({
			month: OCT,
			revision: 1,
			recalc: null,
			lateEntries: 1,
			marksThrough: "2026-11-08T15:00:00.000Z",
			closedAt: "2026-11-05T15:00:00.000Z",
		});
		expect(dining(u?.close as MonthCloseRecord)).toMatchObject({
			activity: -6_000_000,
			left: 24_000_000,
		});
		expect(u?.close.checkpoint?.carry).toEqual({ dining: 24_000_000 });
		expect(lateEntries).toHaveBeenCalledWith(OCT, "2026-11-05T15:00:00.000Z");
	});

	it("made after the window (Nov 12) is revision 2, with what it did to today's numbers", async () => {
		const { store, closes } = await closedStore();
		await put(store, lateRow);
		const pass = await bookMonthClose(
			request(store, {
				at: NOV_14,
				closes,
				marks: [mark("2026-11-12T15:00:00.000Z")],
			}),
		);
		expect(pass.updates.map((u) => [u.close.month, u.kind])).toEqual([
			[OCT, "revised"],
		]);
		expect(pass.updates[0]?.close).toMatchObject({
			revision: 2,
			lateEntries: 0,
			marksThrough: "2026-11-12T15:00:00.000Z",
			// closedAt is the first close's, whatever a revision does.
			closedAt: "2026-11-05T15:00:00.000Z",
			// Today (November) Dining was 25,000,000 - 4,450,000 and is
			// 24,000,000 - 4,450,000 now. To assign does not move (no overspend).
			recalc: {
				changeId: "chg-1",
				at: "2026-11-14T15:00:00.000Z",
				earliestMonth: OCT,
				toAssign: 0,
				envelopes: [{ id: "dining", delta: -1_000_000 }],
			},
		});
	});

	it("a change from a later month does not reach September or October", async () => {
		const { store, closes } = await closedStore();
		await put(store, ars("nov-late", "10000", "2026-11-09T15:00:00Z"));
		const pass = await bookMonthClose(
			request(store, {
				at: NOV_14,
				closes,
				marks: [mark("2026-11-12T15:00:00.000Z", NOV)],
			}),
		);
		expect(pass.updates).toEqual([]);
	});

	it("a change that no mark names is found, and today decides: inside the window in place, after it a revision", async () => {
		const { store, closes } = await closedStore();
		await put(store, lateRow);
		const inside = await bookMonthClose(
			request(store, { at: at("2026-11-09T15:00:00.000Z"), closes }),
		);
		expect(inside.updates.map((u) => u.kind)).toEqual(["late"]);
		const after = await bookMonthClose(request(store, { at: NOV_14, closes }));
		expect(after.updates.map((u) => u.kind)).toEqual(["revised"]);
	});

	it("made before the close itself (the close missed it) folds in place whatever the window", async () => {
		const { store, closes } = await closedStore();
		await put(store, lateRow);
		// Made Nov 3, a device that sent it late. The close, at Nov 5, did not have it.
		const pass = await bookMonthClose(
			request(store, {
				at: NOV_14,
				closes: closes.map((c) => ({
					...c,
					closedAt: "2026-11-13T15:00:00.000Z",
				})),
				marks: [mark("2026-11-12T15:00:00.000Z")],
			}),
		);
		expect(pass.updates.map((u) => u.kind)).toEqual(["late"]);
	});
});

describe("marks already covered by a close", () => {
	/** `count` ARS 100.00 Dining rows dated Oct 20, ids from `from`, one 10,000 each. */
	const rows = (from: number, count: number) =>
		Array.from({ length: count }, (_, i) =>
			ars(`oct-extra-${from + i}`, "100", "2026-10-20T15:00:00Z"),
		);
	const marksFor = (from: number, count: number, first: string) =>
		Array.from({ length: count }, (_, i) =>
			mark(new Date(Date.parse(first) + (from + i) * 60_000).toISOString()),
		);

	it("21 edits absorbed inside the window, then one more first read after it, still fold in place", async () => {
		const { store, closes } = await closedStore();
		await put(store, ...rows(0, 21));
		const all = marksFor(0, 21, "2026-11-08T15:00:00.000Z");
		const absorbed = await bookMonthClose(
			request(store, {
				at: at("2026-11-09T15:00:00.000Z"),
				closes,
				marks: all,
			}),
		);
		// 21 marks collapse into one stamped now (Nov 9, inside the window): in place.
		expect(absorbed.updates.map((u) => u.kind)).toEqual(["late"]);
		const [first] = absorbed.updates;
		// 25,000,000 - 21 x 10,000; it covers the newest of the 21 marks, not "now".
		expect(dining(first?.close as MonthCloseRecord)?.left).toBe(24_790_000);
		expect(first?.close.marksThrough).toBe("2026-11-08T15:20:00.000Z");

		// One more, made Nov 10 (inside), first read Nov 14 (after the window).
		await put(store, ...rows(21, 1));
		const next = await bookMonthClose(
			request(store, {
				at: NOV_14,
				closes: sealed(absorbed, closes),
				marks: [...all, mark("2026-11-10T15:00:00.000Z")],
			}),
		);
		expect(next.updates.map((u) => [u.kind, u.close.revision])).toEqual([
			["late", 1],
		]);
		expect(dining(next.updates[0]?.close as MonthCloseRecord)?.left).toBe(
			24_780_000,
		);
		expect(next.updates[0]?.close.marksThrough).toBe(
			"2026-11-10T15:00:00.000Z",
		);
	});

	it("21 marks in one pass collapse to one stamped now: read after the window it is a revision, 20 are not", async () => {
		const { store, closes } = await closedStore();
		await put(store, ...rows(0, 20));
		const twenty = marksFor(0, 20, "2026-11-08T15:00:00.000Z");
		const kept = await bookMonthClose(
			request(store, { at: NOV_14, closes, marks: twenty }),
		);
		expect(kept.updates.map((u) => [u.kind, u.close.revision])).toEqual([
			["late", 1],
		]);
		await put(store, ...rows(20, 1));
		const collapsed = await bookMonthClose(
			request(store, {
				at: NOV_14,
				closes,
				marks: marksFor(0, 21, "2026-11-08T15:00:00.000Z"),
			}),
		);
		expect(collapsed.updates.map((u) => [u.kind, u.close.revision])).toEqual([
			["revised", 2],
		]);
	});

	it("a mark that reaches a close without moving its numbers is covered all the same", async () => {
		const { store, closes } = await closedStore();
		const pass = await bookMonthClose(
			request(store, {
				at: NOV_14,
				closes,
				marks: [mark("2026-11-08T15:00:00.000Z")],
			}),
		);
		expect(
			pass.updates.map((u) => [u.kind, u.close.month, u.close.marksThrough]),
		).toEqual([["refreshed", OCT, "2026-11-08T15:00:00.000Z"]]);
		expect(pass.updates[0]?.close.summary).toEqual(closes[1]?.summary);
		expect(pass.updates[0]?.close.revision).toBe(1);
	});

	it("a first close covers the marks that reach it", async () => {
		const store = storeOf(world());
		const pass = await bookMonthClose(
			request(store, {
				marks: [
					mark("2026-10-20T15:00:00.000Z"),
					mark("2026-11-01T15:00:00.000Z"),
				],
			}),
		);
		// September is reached by neither (both start in October); October by both.
		expect(pass.firstCloses.map((c) => [c.month, c.marksThrough])).toEqual([
			[SEP, null],
			[OCT, "2026-11-01T15:00:00.000Z"],
		]);
	});
});

describe("the settled store only", () => {
	// A queued Dining row of ARS 20,000.00 on Nov 8, as an outbox entry.
	const queued = (row: TableRows["expenses"]): PendingEntry => ({
		clientId: "q1",
		entity: "expenses",
		targetId: row.id,
		payload: {},
		bookedAt: NOV_5.getTime(),
		changes: [
			{
				table: "expenses",
				id: row.id,
				before: null,
				after: withoutText(row as ExpenseRow),
			},
		],
		changed: [],
		parked: false,
	});

	it("refuses an overlay of the outbox, which would not be what two devices share", async () => {
		const store = storeOf(world());
		const entry = queued(ars("queued", "20000", "2026-10-25T15:00:00Z"));
		await expect(
			readOverlaid(store, [entry], 0, (tx) =>
				bookMonthClose(request(tx as unknown as MemoryStore)),
			),
		).rejects.toThrow(CloseNotSettled);
	});

	it("two devices with the same settled rows and different queued writes close the same, and a queue does move the overlay", async () => {
		const a = storeOf(world());
		const b = storeOf(world());
		const entry = queued(ars("queued", "20000", "2026-10-25T15:00:00Z"));
		// What an overlay read would see of October on device B: Dining spent 2,000,000 more.
		const overlaid = await readOverlaid(
			b,
			[entry],
			0,
			(tx) => tx.list("expenses").filter((e) => e.id === "queued").length,
		);
		expect(overlaid).toBe(1);
		expect(b.list("expenses").some((e) => e.id === "queued")).toBe(false);
		const passA = await bookMonthClose(request(a));
		const passB = await bookMonthClose(request(b));
		expect(passB).toEqual(passA);
		expect(dining(passB.firstCloses[1] as MonthCloseRecord)?.left).toBe(
			25_000_000,
		);
	});
});

describe("a Limits month", () => {
	const targets = (rows: Rows): Partial<Rows> => ({
		budgetBooks: rows.budgetBooks.map((b) => ({
			...b,
			style: "LIMITS",
			fundingSource: "TARGETS",
		})),
		envelopes: rows.envelopes.map((e) =>
			e.id === "rent"
				? limit(e, "400000")
				: e.id === "dining"
					? limit(e, "300000")
					: e,
		),
		// No November spending: every envelope starts the month at 0.
		expenses: rows.expenses.filter(
			(e) => e.id !== "plain" && e.id !== "booked",
		),
	});
	const limit = (e: TableRows["envelopes"], amount: string) => ({
		...e,
		kind: "MONTHLY",
		targetAmount: amount,
		targetMode: "SET_ASIDE",
		targetCadence: "MONTH",
		leftoverRule: "RETURN",
	});
	const fundRows = (month: number) =>
		["rent", "dining"].map((id) =>
			movementRow(`fund-${month}-${id}`, {
				month,
				toEnvelopeId: id,
				kind: "PLAN_FUND",
				amount: id === "rent" ? "400000" : "300000",
			}),
		);

	it("funds November with each target's need: Rent 40,000,000 and Dining 30,000,000", async () => {
		const store = storeOf(world(targets));
		const pass = await bookMonthClose(request(store));
		expect(pass.funding).toEqual({
			month: NOV,
			rows: [
				{
					kind: "PLAN_FUND",
					fromEnvelopeId: null,
					toEnvelopeId: "rent",
					minor: 40_000_000,
				},
				{
					kind: "PLAN_FUND",
					fromEnvelopeId: null,
					toEnvelopeId: "dining",
					minor: 30_000_000,
				},
			],
		});
	});

	it("funds mid-month: the month has no PLAN_FUND row yet, whenever a pass runs", async () => {
		const store = storeOf(world(targets));
		const pass = await bookMonthClose(
			request(store, { at: at("2026-11-20T15:00:00.000Z") }),
		);
		expect(pass.funding?.month).toBe(NOV);
		expect(pass.funding?.rows).toHaveLength(2);
	});

	it("funds nothing once the month has a PLAN_FUND row, and rows of other months do not count", async () => {
		const some = world((rows) => ({
			...targets(rows),
			budgetMovements: [...rows.budgetMovements, ...fundRows(NOV).slice(0, 1)],
		}));
		expect((await bookMonthClose(request(storeOf(some)))).funding).toBeNull();
		const october = world((rows) => ({
			...targets(rows),
			budgetMovements: [...rows.budgetMovements, ...fundRows(OCT)],
		}));
		expect(
			(await bookMonthClose(request(storeOf(october)))).funding?.rows,
		).toHaveLength(2);
	});

	it("a switch to Limits funds from planFundFrom on: November waits for December", async () => {
		const switched = world((rows) => ({
			...targets(rows),
			budgetBooks: targets(rows).budgetBooks?.map((b) => ({
				...b,
				planFundFrom: 202612,
			})),
		}));
		expect(
			(await bookMonthClose(request(storeOf(switched)))).funding,
		).toBeNull();
	});

	it("a revision of a closed month funds nothing and touches no month's funding rows", async () => {
		const funded = world((rows) => ({
			...targets(rows),
			budgetMovements: [
				...rows.budgetMovements,
				...fundRows(OCT),
				...fundRows(NOV),
			],
		}));
		const store = storeOf(funded);
		const closes = sealed(await bookMonthClose(request(store)));
		await put(store, ars("oct-late", "10000", "2026-10-20T15:00:00Z"));
		const pass = await bookMonthClose(
			request(store, {
				at: NOV_14,
				closes,
				marks: [mark("2026-11-12T15:00:00.000Z")],
			}),
		);
		expect(pass.updates.map((u) => u.kind)).toEqual(["revised"]);
		expect(pass.funding).toBeNull();
	});
});

describe("a currency with no rate", () => {
	// A USD 10 Dining row on Oct 20 with no home amount, and no ARS rate at all.
	const usd = expenseRow("usd-oct", {
		currency: "USD",
		amount: "10",
		amountInUSD: "10",
		homeCurrency: null,
		homeAmount: null,
		date: at("2026-10-20T15:00:00Z"),
	});
	const noRates = world(() => ({ rates: [] }), { expenses: [usd] });

	it("closes anyway: the row is left out of October's numbers and listed in its checkpoint, never valued at 1", async () => {
		const { first } = await closedStore(noRates);
		const oct = first.firstCloses.find((c) => c.month === OCT);
		expect(dining(oct as MonthCloseRecord)).toMatchObject({
			activity: -5_000_000,
			left: 25_000_000,
		});
		const missing = {
			currency: "ARS",
			rateType: "blue",
			date: "2026-10-20",
			rowId: "usd-oct",
		};
		expect(oct?.checkpoint?.missingRates).toEqual([missing]);
		// September closed before the row existed.
		expect(first.firstCloses[0]?.checkpoint?.missingRates).toEqual([]);
	});

	it("when the rate arrives the summary differs: in place inside the window, a revision after it", async () => {
		const { store, closes } = await closedStore(noRates);
		// ARS blue 1,500 dated Oct 1: USD 10 is ARS 15,000.00 = 1,500,000.
		await store.transaction((tx) =>
			tx.put("rates", {
				id: "r-late",
				currency: "ARS",
				type: "blue",
				rate: "1500",
				date: at("2026-10-01T00:00:00Z"),
			}),
		);
		const inside = await bookMonthClose(
			request(store, { at: at("2026-11-09T15:00:00.000Z"), closes }),
		);
		expect(inside.updates.map((u) => u.kind)).toEqual(["late"]);
		expect(dining(inside.updates[0]?.close as MonthCloseRecord)?.left).toBe(
			23_500_000,
		);
		expect(inside.updates[0]?.close.checkpoint?.missingRates).toEqual([]);
		const after = await bookMonthClose(request(store, { at: NOV_14, closes }));
		expect(after.updates.map((u) => [u.kind, u.close.revision])).toEqual([
			["revised", 2],
		]);
	});
});

describe("shared costs: the block's keys for people and events are per block", () => {
	/**
	 * A USD 20 cost fronted for one person on `day` (month `month`): the
	 * block's effect, balance and event, the person named `who` and the event
	 * `event` (p1 and e1 in one block, p2 and e2 after a renumbering).
	 */
	const shared =
		(month: number, day: string, who: string, event: string) =>
		(rows: Rows): Partial<Rows> => ({
			budgetSnapshot: rows.budgetSnapshot.map((snap) => ({
				...snap,
				splits: {
					...snap.splits,
					effects: [
						{
							eventId: event,
							date: day,
							month,
							counterparty: who,
							currency: "USD",
							term: "FRONTED" as const,
							minor: 3_090_000,
							fx: 0,
						},
					],
					balances: [
						{
							counterparty: who,
							currency: "USD",
							native: 2000,
							basis: 3_090_000,
							oldestOpen: day,
						},
					],
					events: [
						{
							id: event,
							kind: "FRONT" as const,
							counterparty: who,
							currency: "USD",
							date: day,
							month,
							native: 2000,
							value: 3_090_000,
						},
					],
				},
			})),
		});

	it("a month with a shared cost is refused, naming the months, and nothing is returned", async () => {
		const store = storeOf(world(shared(OCT, "2026-10-12", "p1", "e1")));
		const refused = bookMonthClose(request(store));
		await expect(refused).rejects.toBeInstanceOf(CloseNeedsStablePeople);
		// September closes before the cost; October, which holds it, and every later month does not.
		await expect(refused).rejects.toMatchObject({ months: [OCT] });
	});

	/** The block lists a shared cost's missing rate (and a nearest-rate row) under its per-block row key. */
	const keyedRates =
		(rowId: string) =>
		(rows: Rows): Partial<Rows> => ({
			budgetSnapshot: rows.budgetSnapshot.map((snap) => ({
				...snap,
				splits: {
					...snap.splits,
					missingRates: [
						{
							currency: "ARS",
							rateType: "blue",
							date: "2026-10-20",
							rowId,
						},
					],
				},
			})),
		});

	it("a shared cost with no rate makes no event, but its missing rate carries the block's row key: refused", async () => {
		const store = storeOf(world(keyedRates("e1")));
		await expect(bookMonthClose(request(store))).rejects.toMatchObject({
			name: "CloseNeedsStablePeople",
			months: [OCT],
		});
	});

	it("a row nearest-rate valued under a block key is refused the same way", async () => {
		const store = storeOf(
			world((rows) => ({
				budgetSnapshot: rows.budgetSnapshot.map((snap) => ({
					...snap,
					splits: {
						...snap.splits,
						approximate: [{ rowId: "e2", date: "2026-10-20" }],
					},
				})),
			})),
		);
		await expect(bookMonthClose(request(store))).rejects.toMatchObject({
			months: [OCT],
		});
	});

	it("a missing rate on the user's own expense (its own id) still closes", async () => {
		const store = storeOf(
			world(keyedRates("oct-dining"), {
				expenses: [],
			}),
		);
		const pass = await bookMonthClose(request(store));
		expect(pass.firstCloses.map((c) => c.month)).toEqual([SEP, OCT]);
		expect(pass.firstCloses[1]?.checkpoint?.missingRates).toEqual([
			{
				currency: "ARS",
				rateType: "blue",
				date: "2026-10-20",
				rowId: "oct-dining",
			},
		]);
	});

	it("is refused on a revision pass too: a sealed close is never recomputed from the block's keys", async () => {
		const { closes } = await closedStore();
		const store = storeOf(world(shared(OCT, "2026-10-12", "p1", "e1")));
		await expect(
			bookMonthClose(request(store, { at: NOV_14, closes })),
		).rejects.toMatchObject({ months: [OCT] });
	});

	it("is refused when a sealed close already lists people held for, whatever the block holds", async () => {
		const { closes } = await closedStore();
		const held = closes.map((c) =>
			c.month === OCT
				? {
						...c,
						summary: {
							...c.summary,
							held: [
								{
									counterparty: "shadow:abc",
									currency: "USD",
									native: 2000,
									held: 3_090_000,
								},
							],
						},
					}
				: c,
		);
		await expect(
			bookMonthClose(request(storeOf(world()), { at: NOV_14, closes: held })),
		).rejects.toMatchObject({ months: [OCT] });
	});

	it("a cost in the current month leaves the closed months alone, and a renumbered block never produces a revision", async () => {
		const first = storeOf(world(shared(NOV, "2026-11-10", "p1", "e1")));
		const closed = await bookMonthClose(request(first));
		expect(closed.firstCloses.map((c) => c.month)).toEqual([SEP, OCT]);
		const closes = sealed(closed);
		// The next pull numbers the person p2 and the event e2.
		const renumbered = storeOf(world(shared(NOV, "2026-11-10", "p2", "e2")));
		const again = await bookMonthClose(
			request(renumbered, { at: NOV_14, closes }),
		);
		expect(again).toEqual({ firstCloses: [], updates: [], funding: null });
	});

	it("a book without shared costs closes as before", async () => {
		const { first } = await closedStore();
		expect(first.firstCloses.map((c) => c.month)).toEqual([SEP, OCT]);
	});
});
