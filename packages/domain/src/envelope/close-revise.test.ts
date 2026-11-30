/**
 * The late window and the revision decisions (PR2 of
 * docs/roadmap/slice-device-month-close.md), hand-derived in ARS minor units
 * (centavos).
 *
 * Window: October (start day 1) ends Oct 31, so its window ends Nov 7. With a
 * start day of 15, October runs Oct 15 to Nov 14 and its window ends Nov 21.
 *
 * Book: starts October 2026, today in December.
 *   Oct  in 1,000,000.00 (100,000,000). food assigned 300,000.00
 *        (30,000,000), spent -100,000.00 (-10,000,000): Left 20,000,000.
 *   Nov  nothing. food carries 20,000,000 in and out.
 * A correction after the close makes October's food spend -150,000.00
 * (-15,000,000): October Left 15,000,000, November's too.
 */
import { describe, expect, it } from "vitest";
import type { StoredCheckpoint } from "./checkpoint";
import {
	inLateWindow,
	lateOnly,
	MARK_COLLAPSE_AT,
	reviseCloses,
} from "./close-revise";
import { type ActivityEntry, computeBook, type EngineInput } from "./engine";
import { closeCheckpoint, closeSummary } from "./month-close";

const OCT = 202610;
const NOV = 202611;
const DEC = 202612;
const periods = [{ fromMonth: OCT, startDay: 1 }];
const day15 = [{ fromMonth: OCT, startDay: 15 }];

describe("inLateWindow", () => {
	it("October's window includes Nov 7 and ends there", () => {
		expect(inLateWindow(periods, OCT, "2026-10-31")).toBe(true);
		expect(inLateWindow(periods, OCT, "2026-11-07")).toBe(true);
		expect(inLateWindow(periods, OCT, "2026-11-08")).toBe(false);
	});

	it("a start day of 15 moves the window with the month: Nov 21", () => {
		expect(inLateWindow(day15, OCT, "2026-11-21")).toBe(true);
		expect(inLateWindow(day15, OCT, "2026-11-22")).toBe(false);
	});

	it("the collapse limit is the migration's 20", () => {
		expect(MARK_COLLAPSE_AT).toBe(20);
	});
});

describe("lateOnly", () => {
	const base = { periods, today: "2026-11-07" };

	it("with no change on record today decides: Nov 7 is inside, Nov 8 is not", () => {
		expect(lateOnly({ ...base, changes: [] }, OCT)).toBe(true);
		expect(lateOnly({ ...base, today: "2026-11-08", changes: [] }, OCT)).toBe(
			false,
		);
	});

	it("every change that reached the month must be inside; one after the window makes a revision", () => {
		const inside = { fromMonth: OCT, day: "2026-11-03" };
		const after = { fromMonth: OCT, day: "2026-11-08" };
		expect(lateOnly({ ...base, changes: [inside, inside] }, OCT)).toBe(true);
		expect(lateOnly({ ...base, changes: [inside, after] }, OCT)).toBe(false);
	});

	it("a change from a later month does not reach October, so today decides", () => {
		const later = { fromMonth: NOV, day: "2026-11-20" };
		expect(lateOnly({ ...base, changes: [later] }, OCT)).toBe(true);
		expect(
			lateOnly({ ...base, today: "2026-11-20", changes: [later] }, OCT),
		).toBe(false);
		// It does reach November, whose window is open until Dec 7.
		expect(lateOnly({ ...base, changes: [later] }, NOV)).toBe(true);
	});

	it("a change made before the close itself folds in place whatever the window, only on a device that says when", () => {
		const closedAt = Date.parse("2026-11-20T15:00:00Z");
		const missed = {
			fromMonth: OCT,
			day: "2026-11-15",
			madeAt: Date.parse("2026-11-15T15:00:00Z"),
		};
		const after = {
			fromMonth: OCT,
			day: "2026-11-21",
			madeAt: Date.parse("2026-11-21T15:00:00Z"),
		};
		expect(lateOnly({ ...base, changes: [missed] }, OCT, closedAt)).toBe(true);
		expect(lateOnly({ ...base, changes: [after] }, OCT, closedAt)).toBe(false);
		// The server has no closedAt: the same change is a revision there.
		expect(lateOnly({ ...base, changes: [missed] }, OCT)).toBe(false);
		// A change with no madeAt is never excused by it.
		expect(
			lateOnly(
				{ ...base, changes: [{ fromMonth: OCT, day: "2026-11-15" }] },
				OCT,
				closedAt,
			),
		).toBe(false);
	});
});

describe("reviseCloses", () => {
	const food = {
		id: "food",
		kind: "MONTHLY" as const,
		leftoverRule: "CARRY" as const,
		sweepToId: null,
		categoryIds: ["c-food"],
	};
	const other = {
		id: "else",
		kind: "NONE" as const,
		leftoverRule: "CARRY" as const,
		sweepToId: null,
		categoryIds: [],
	};
	const spent = (minor: number): ActivityEntry => ({
		id: "e1",
		month: OCT,
		date: "2026-10-12",
		minor,
		source: "SPENT",
		categoryId: "c-food",
	});
	const bookWith = (minor: number): EngineInput => ({
		startMonth: OCT,
		currentMonth: DEC,
		defaultEnvelopeId: "else",
		envelopes: [food, other],
		moneyIn: [{ id: "in", month: OCT, minor: 100_000_000, source: "INCOME" }],
		movements: [
			{ id: "m1", month: OCT, from: null, to: "food", minor: 30_000_000 },
		],
		activity: [spent(minor)],
		splits: [],
	});
	const originalInput = bookWith(-10_000_000);
	const originalState = computeBook(originalInput);
	const checkpointFor =
		(state: ReturnType<typeof computeBook>) => (month: number) =>
			closeCheckpoint(
				{
					checkpoint: null,
					missingRates: [],
					approximate: [],
					periods,
					prints: new Map(),
				},
				state,
				month,
			);
	const summaryFor =
		(input: EngineInput, state: ReturnType<typeof computeBook>) =>
		(month: number) =>
			closeSummary({ input, state, month, currency: "ARS", events: [] });
	const stored = [OCT, NOV].map((month) => ({
		month,
		summary: summaryFor(originalInput, originalState)(month),
		checkpoint: checkpointFor(originalState)(month) as StoredCheckpoint | null,
	}));
	const corrected = bookWith(-15_000_000);
	const correctedState = computeBook(corrected);
	const run = (
		p: Partial<Parameters<typeof reviseCloses<(typeof stored)[number]>>[0]>,
	) =>
		reviseCloses({
			closes: stored,
			from: OCT,
			summaryOf: summaryFor(corrected, correctedState),
			checkpointOf: checkpointFor(correctedState),
			isLate: () => true,
			effect: {
				input: corrected,
				state: correctedState,
				changeId: "chg-1",
				at: "2026-12-10T15:00:00.000Z",
			},
			...p,
		});
	const foodLeft = (s: { envelopes: Array<{ id: string; left: number }> }) =>
		s.envelopes.find((e) => e.id === "food")?.left;

	it("both months moved inside their windows: updated in place, no recalculation", () => {
		const v = run({});
		expect(v.map((x) => [x.close.month, x.kind, x.recalc])).toEqual([
			[OCT, "late", null],
			[NOV, "late", null],
		]);
		// Left 30,000,000 - 15,000,000, carried into November untouched.
		expect(v.map((x) => foodLeft(x.summary))).toEqual([15_000_000, 15_000_000]);
		expect(v.every((x) => x.checkpointMoved)).toBe(true);
	});

	it("October past its window is a revision; its recalculation is what the correction does to today", () => {
		const v = run({ isLate: (c) => c.month === NOV });
		expect(v.map((x) => [x.close.month, x.kind])).toEqual([
			[OCT, "revised"],
			[NOV, "late"],
		]);
		// Today (December): food's Left was 20,000,000 and is 15,000,000 now;
		// the correction touches no To assign (food never overspent).
		expect(v[0]?.recalc).toEqual({
			changeId: "chg-1",
			at: "2026-12-10T15:00:00.000Z",
			earliestMonth: OCT,
			toAssign: 0,
			envelopes: [{ id: "food", delta: -5_000_000 }],
		});
		// The recalculation belongs to the revised closes only.
		expect(v[1]?.recalc).toBeNull();
	});

	it("nothing moved: both stay as they were, and a close with no stored checkpoint still gets one", () => {
		const same = run({
			summaryOf: summaryFor(originalInput, originalState),
			checkpointOf: checkpointFor(originalState),
		});
		expect(same.map((x) => [x.kind, x.checkpointMoved])).toEqual([
			["same", false],
			["same", false],
		]);
		const bare = reviseCloses({
			closes: stored.map((c) => ({ ...c, checkpoint: null })),
			from: OCT,
			summaryOf: summaryFor(originalInput, originalState),
			checkpointOf: checkpointFor(originalState),
			isLate: () => true,
			effect: {
				input: originalInput,
				state: originalState,
				changeId: "c",
				at: "t",
			},
		});
		expect(bare.map((x) => [x.kind, x.checkpointMoved])).toEqual([
			["same", true],
			["same", true],
		]);
	});

	it("only the closes from `from` on are recomputed", () => {
		expect(run({ from: NOV }).map((x) => x.close.month)).toEqual([NOV]);
	});
});
