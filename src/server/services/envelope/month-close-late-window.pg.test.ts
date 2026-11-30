/**
 * The late window, the dirty marks behind it, and the acknowledgement, as the
 * server decides them today (PR0 of docs/roadmap/slice-device-month-close.md).
 * Behavior is pinned, not chosen. Real Postgres, frozen clock, ARS book at
 * blue (1,545 per USD), Buenos Aires, start day 1, set up Oct 1.
 *
 * Every book here is `arsDiningBook`: Dining assigned 300,000.00
 * (30,000,000 centavos) in October, 100,000.00 (10,000,000) spent on Oct 12.
 * Dining's Left at October's end: 20,000,000, carried, so November opens
 * with 20,000,000. October's window ends Nov 7 (7 days after Oct 31), and
 * November's ends Dec 7. A change is judged on the Buenos Aires day of its
 * budget_dirty createdAt, never on the day the read happens.
 *
 * Revision numbers start at 1 (the column default); a change after the
 * window makes the next one, 2.
 */
import { addMonths } from "@retrospend/domain/envelope/calendar";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { adminDb, fixtureDb } from "~/test/pg-harness";
import {
	ARS_RATES,
	arsDiningBook,
	closeAt,
	closesOf,
	installRates,
	OCT_1,
	removeRates,
	spend,
	stampMarks,
	type World,
} from "./__tests__/close-world";
import { acknowledge } from "./book-read.service";
import { getMonth, getMonthSummary } from "./read.service";

const NOV_1 = new Date("2026-11-01T15:00:00Z");

beforeAll(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(OCT_1);
	await installRates(ARS_RATES);
});

afterAll(async () => {
	vi.useRealTimers();
	await removeRates(ARS_RATES);
});

const dining = (s: Awaited<ReturnType<typeof getMonthSummary>>, w: World) =>
	s?.summary.envelopes.find((e) => e.id === w.env.Dining);

/** October closes at the first read of Nov 1. */
async function closedOctober() {
	const { w, row } = await arsDiningBook();
	await closeAt(w, NOV_1);
	return { w, row };
}

/** A Dining row of ARS 30,000.00 (3,000,000) dated Oct 30, made at `madeAt`, with its mark judged on that day. */
async function lateDinner(w: World, madeAt: Date) {
	vi.setSystemTime(madeAt);
	await spend(w, {
		amount: "30000",
		currency: "ARS",
		date: "2026-10-30T15:00:00Z",
		categoryName: "Dining",
	});
	await stampMarks(w, madeAt);
}

describe("a change judged by the day it was made, not the day it is read", () => {
	it("made Nov 5 (inside) and first read Nov 20 (after the window): October updates in place, 17,000,000, one late entry, no change", async () => {
		const { w } = await closedOctober();
		await lateDinner(w, new Date("2026-11-05T15:00:00Z"));
		const read = new Date("2026-11-20T15:00:00Z");
		const run = await closeAt(w, read);
		expect(run).toEqual({
			closed: [],
			late: [202610],
			revised: [],
			funded: 0,
		});
		const oct = await getMonthSummary(w.userId, 202610, read);
		// 30,000,000 assigned - 10,000,000 - 3,000,000 spent.
		expect(dining(oct, w)).toMatchObject({
			activity: -13_000_000,
			left: 17_000_000,
			carried: 17_000_000,
		});
		expect(oct).toMatchObject({
			revision: 1,
			lateEntries: 1,
			change: null,
			acknowledgedRevision: null,
		});
		// The marks it saw are gone; November (still open) holds the 17,000,000.
		await expect(
			adminDb.budgetDirty.count({ where: { bookId: w.bookId } }),
		).resolves.toBe(0);
		const nov = await getMonth(w.userId, undefined, read);
		expect(
			nov?.groups.flatMap((g) => g.envelopes).find((e) => e.id === w.env.Dining)
				?.left.minor,
		).toBe(17_000_000);
	});

	it("made Nov 8 (the day after the window ends): October is revised to 2, with today's effect: Dining -3,000,000 and To assign 0", async () => {
		const { w } = await closedOctober();
		await lateDinner(w, new Date("2026-11-08T15:00:00Z"));
		const read = new Date("2026-11-20T15:00:00Z");
		const run = await closeAt(w, read);
		expect(run).toEqual({
			closed: [],
			late: [],
			revised: [202610],
			funded: 0,
		});
		const oct = await getMonthSummary(w.userId, 202610, read);
		expect(dining(oct, w)?.left).toBe(17_000_000);
		expect(oct).toMatchObject({ revision: 2, lateEntries: null });
		expect(oct?.change).toEqual({
			earliestMonth: 202610,
			// Spending moves an envelope's Left, never To assign.
			toAssign: { minor: 0, currency: "ARS" },
			envelopes: [
				{ id: w.env.Dining, delta: { minor: -3_000_000, currency: "ARS" } },
			],
			at: read.toISOString(),
		});
	});

	it("a change that moves no number leaves the revision and the stored summary where they were", async () => {
		const { w } = await closedOctober();
		const before = (await closesOf(w))[0];
		// An edit that touches no amount, date or category (only the row's update time) still marks the book, but the recomputed summary is equal.
		await fixtureDb.expense.updateMany({
			where: { userId: w.userId },
			data: { updatedAt: new Date("2026-11-20T15:00:00Z") },
		});
		await stampMarks(w, new Date("2026-11-20T15:00:00Z"));
		const run = await closeAt(w, new Date("2026-11-21T15:00:00Z"));
		expect(run).toMatchObject({ late: [], revised: [] });
		const after = (await closesOf(w))[0];
		expect(after?.revision).toBe(1);
		expect(after?.summary).toEqual(before?.summary);
	});
});

describe("past 20 marks the book's marks collapse to one stamped now", () => {
	// Each Dining row is ARS 100.00 (10,000), dated Oct 10, made in its own
	// transaction. 20 marks stay 20; the 21st write deletes them and leaves
	// one mark from the earliest month stamped by the database clock (the real
	// day, long after October's window). The twenty were back-dated to Nov 3,
	// inside the window, and that judgment is lost with the collapse.
	async function marksAfter(count: number) {
		const { w } = await closedOctober();
		vi.setSystemTime(new Date("2026-11-03T15:00:00Z"));
		for (let i = 0; i < count; i++) {
			await spend(w, {
				amount: "100",
				currency: "ARS",
				date: "2026-10-10T15:00:00Z",
				categoryName: "Dining",
			});
			// Marks of one millisecond from one transaction are one mark; separate writes are not.
			await new Promise((r) => setTimeout(r, 4));
			if (i === 19) await stampMarks(w, new Date("2026-11-03T15:00:00Z"));
		}
		return w;
	}

	it("20 rows leave 20 marks, all inside the window: October updates in place, 19,800,000, 20 late entries", async () => {
		const w = await marksAfter(20);
		const marks = await adminDb.budgetDirty.findMany({
			where: { bookId: w.bookId },
		});
		expect(marks).toHaveLength(20);
		const read = new Date("2026-11-05T15:00:00Z");
		expect(await closeAt(w, read)).toMatchObject({
			late: [202610],
			revised: [],
		});
		const oct = await getMonthSummary(w.userId, 202610, read);
		// 20,000,000 - 20 x 10,000.
		expect(dining(oct, w)?.left).toBe(19_800_000);
		expect(oct).toMatchObject({ revision: 1, lateEntries: 20 });
	});

	it("a 21st row collapses them to 1 mark from October stamped now: the same read now revises October to 2", async () => {
		const w = await marksAfter(21);
		const marks = await adminDb.budgetDirty.findMany({
			where: { bookId: w.bookId },
		});
		expect(marks).toHaveLength(1);
		expect(marks[0]?.fromMonth).toBe(202610);
		// Stamped by the database clock: not Nov 3, and past October's window.
		expect(marks[0]?.createdAt.getTime()).toBeGreaterThan(
			new Date("2026-11-08T00:00:00Z").getTime(),
		);
		const read = new Date("2026-11-05T15:00:00Z");
		expect(await closeAt(w, read)).toMatchObject({
			late: [],
			revised: [202610],
		});
		const oct = await getMonthSummary(w.userId, 202610, read);
		// 20,000,000 - 21 x 10,000.
		expect(dining(oct, w)?.left).toBe(19_790_000);
		expect(oct).toMatchObject({ revision: 2, lateEntries: null });
	});
});

describe("a date move or a delete reaches the earliest month it touches", () => {
	/** Both months closed at Dec 2; the person edits at Dec 3 (October's window ended Nov 7, November's ends Dec 7). */
	async function closedTwoMonths() {
		const { w, row } = await arsDiningBook();
		await closeAt(w, new Date("2026-12-02T15:00:00Z"));
		vi.setSystemTime(new Date("2026-12-03T15:00:00Z"));
		return { w, row };
	}
	const READ = new Date("2026-12-04T15:00:00Z");

	it("moving the Oct 12 dinner to Dec 5 marks from October (the earlier of the two dates): October is revised, November updates in place", async () => {
		const { w, row } = await closedTwoMonths();
		await adminDb.budgetDirty.deleteMany({ where: { bookId: w.bookId } });
		await fixtureDb.expense.update({
			where: { id: row.id },
			data: { date: new Date("2026-12-05T15:00:00Z") },
		});
		const marks = await adminDb.budgetDirty.findMany({
			where: { bookId: w.bookId },
		});
		expect(marks.map((m) => m.fromMonth)).toEqual([202610]);
		await stampMarks(w, new Date("2026-12-03T15:00:00Z"));
		expect(await closeAt(w, READ)).toMatchObject({
			late: [202611],
			revised: [202610],
		});
		const oct = await getMonthSummary(w.userId, 202610, READ);
		// The dinner left October: 30,000,000 assigned, nothing spent.
		expect(dining(oct, w)).toMatchObject({ activity: 0, left: 30_000_000 });
		expect(oct?.revision).toBe(2);
		const nov = await getMonthSummary(w.userId, 202611, READ);
		expect(dining(nov, w)).toMatchObject({
			carryIn: 30_000_000,
			left: 30_000_000,
		});
		expect(nov?.revision).toBe(1);
		// The dinner now counts in December: 30,000,000 - 10,000,000.
		const dec = await getMonth(w.userId, undefined, READ);
		expect(
			dec?.groups.flatMap((g) => g.envelopes).find((e) => e.id === w.env.Dining)
				?.left.minor,
		).toBe(20_000_000);
	});

	it("moving a December dinner back to Oct 12 marks from October too", async () => {
		const { w } = await arsDiningBook();
		const dec = await spend(w, {
			amount: "10000",
			currency: "ARS",
			date: "2026-12-05T15:00:00Z",
			categoryName: "Dining",
		});
		await closeAt(w, new Date("2026-12-02T15:00:00Z"));
		vi.setSystemTime(new Date("2026-12-03T15:00:00Z"));
		await adminDb.budgetDirty.deleteMany({ where: { bookId: w.bookId } });
		await fixtureDb.expense.update({
			where: { id: dec.id },
			data: { date: new Date("2026-10-13T15:00:00Z") },
		});
		const marks = await adminDb.budgetDirty.findMany({
			where: { bookId: w.bookId },
		});
		expect(marks.map((m) => m.fromMonth)).toEqual([202610]);
		await stampMarks(w, new Date("2026-12-03T15:00:00Z"));
		expect(await closeAt(w, READ)).toMatchObject({
			late: [202611],
			revised: [202610],
		});
		const oct = await getMonthSummary(w.userId, 202610, READ);
		// 100,000.00 + 10,000.00 spent in October: 30,000,000 - 11,000,000.
		expect(dining(oct, w)?.left).toBe(19_000_000);
	});

	it("deleting the Oct 12 dinner marks from its date: the same October revision", async () => {
		const { w, row } = await closedTwoMonths();
		await adminDb.budgetDirty.deleteMany({ where: { bookId: w.bookId } });
		await fixtureDb.expense.delete({ where: { id: row.id } });
		const marks = await adminDb.budgetDirty.findMany({
			where: { bookId: w.bookId },
		});
		expect(marks.map((m) => m.fromMonth)).toEqual([202610]);
		await stampMarks(w, new Date("2026-12-03T15:00:00Z"));
		expect(await closeAt(w, READ)).toMatchObject({
			late: [202611],
			revised: [202610],
		});
		const oct = await getMonthSummary(w.userId, 202610, READ);
		expect(dining(oct, w)?.left).toBe(30_000_000);
		expect(addMonths(202610, 1)).toBe(202611);
	});
});

describe("acknowledging a month, then a revision", () => {
	it("Done for revision 1 stays at revision 1 through an in-place update; a revision to 2 leaves the acknowledgement behind at 1, acknowledged time untouched", async () => {
		const { w } = await closedOctober();
		const ackAt = new Date("2026-11-02T15:00:00Z");
		await expect(
			acknowledge(w.userId, { month: 202610, revision: 1 }, ackAt),
		).resolves.toEqual({ month: 202610, acknowledgedRevision: 1 });
		let row = (await closesOf(w))[0];
		expect(row).toMatchObject({ ackRevision: 1, acknowledgedAt: ackAt });

		// Inside the window: in place, still revision 1, so still acknowledged.
		await lateDinner(w, new Date("2026-11-05T15:00:00Z"));
		await closeAt(w, new Date("2026-11-06T15:00:00Z"));
		const inPlace = await getMonthSummary(
			w.userId,
			202610,
			new Date("2026-11-06T15:00:00Z"),
		);
		expect(inPlace).toMatchObject({ revision: 1, acknowledgedRevision: 1 });

		// After the window: revision 2; the ack columns are not touched by a revision.
		await lateDinner(w, new Date("2026-11-20T15:00:00Z"));
		await closeAt(w, new Date("2026-11-21T15:00:00Z"));
		row = (await closesOf(w))[0];
		expect(row).toMatchObject({
			revision: 2,
			ackRevision: 1,
			acknowledgedAt: ackAt,
		});
		const dto = await getMonthSummary(
			w.userId,
			202610,
			new Date("2026-11-21T15:00:00Z"),
		);
		expect(dto).toMatchObject({ revision: 2, acknowledgedRevision: 1 });
	});

	it("an ack never lowers ackRevision: a stale Done for revision 1 after Done for 2 keeps 2, but moves acknowledgedAt to the later time", async () => {
		const { w } = await closedOctober();
		await lateDinner(w, new Date("2026-11-20T15:00:00Z"));
		await closeAt(w, new Date("2026-11-21T15:00:00Z"));
		expect((await closesOf(w))[0]?.revision).toBe(2);
		const first = new Date("2026-11-22T15:00:00Z");
		const later = new Date("2026-11-23T15:00:00Z");
		await acknowledge(w.userId, { month: 202610, revision: 2 }, first);
		await expect(
			acknowledge(w.userId, { month: 202610, revision: 1 }, later),
		).resolves.toEqual({ month: 202610, acknowledgedRevision: 2 });
		expect((await closesOf(w))[0]).toMatchObject({
			ackRevision: 2,
			acknowledgedAt: later,
		});
	});

	it("refuses a Done above the close's revision, and a month that has not closed, writing nothing", async () => {
		const { w } = await closedOctober();
		await expect(
			acknowledge(w.userId, { month: 202610, revision: 2 }, NOV_1),
		).rejects.toMatchObject({
			code: "INVALID",
			message: "that revision does not exist yet",
		});
		await expect(
			acknowledge(w.userId, { month: 202611, revision: 1 }, NOV_1),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "that month has not closed",
		});
		expect((await closesOf(w))[0]).toMatchObject({
			ackRevision: null,
			acknowledgedAt: null,
		});
	});

	it("an acknowledgement does not close anything: Done on a month that is due but unclosed is NOT_FOUND", async () => {
		const { w } = await arsDiningBook();
		vi.setSystemTime(NOV_1);
		await expect(
			acknowledge(w.userId, { month: 202610, revision: 1 }, NOV_1),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(await closesOf(w)).toEqual([]);
	});
});
