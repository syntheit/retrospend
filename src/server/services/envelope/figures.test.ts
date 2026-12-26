/**
 * The budget figures pick numbers out of what BudgetReads returns, so any
 * store that answers the reads (Postgres, a device) gets the same figures.
 * A fake store here, ARS book: expected values by hand.
 */
import { describe, expect, it } from "vitest";
import { type FigureScope, NOT_APPLICABLE } from "~/server/figures/registry";
import {
	type BudgetReads,
	createBudgetFigures,
	DEFAULT_ENVELOPE,
} from "./figures";
import type { MonthRead } from "./month-read";

const ars = (minor: number) => ({ minor, currency: "ARS" });
const env = (id: string, left: number, weekly?: number) => ({
	id,
	left: ars(left),
	spent: ars(left / 2),
	leftThisWeek: weekly === undefined ? null : { amount: ars(weekly) },
});

const view = {
	dto: {
		book: { currency: "ARS", style: "FLEX", defaultEnvelopeId: "c" },
		toAssign: { amount: ars(70_000_000), terms: { moneyIn: ars(100_000_000) } },
		leftToSpend: { left: ars(12_345_678) },
		owed: { held: ars(0) },
		verdict: { lead: null },
		groups: [
			{
				envelopes: [
					env("a", 1_000_000, 100_050),
					env("b", 500_000, 25_025),
					env("c", 250_000),
				],
			},
		],
	},
} as unknown as MonthRead;

const reads = (month: MonthRead | null): BudgetReads<null> => ({
	month: async () => month,
	plan: async () => null,
	debt: async () => null,
});
const scope = (envelopeId?: string) =>
	({ userId: "u", envelopeId }) as FigureScope;
const figure = (id: string, month: MonthRead | null) => {
	const f = createBudgetFigures(reads(month)).find((d) => d.id === id);
	if (!f) throw new Error(id);
	return f;
};

describe("budget figures over a fake store", () => {
	it("pick the month's numbers", async () => {
		expect(
			await figure("budget.notPlannedYet", view).compute(null, scope()),
		).toEqual(ars(70_000_000));
		expect(await figure("budget.moneyIn", view).compute(null, scope())).toEqual(
			ars(100_000_000),
		);
		expect(
			await figure("envelope.left", view).compute(null, scope("b")),
		).toEqual(ars(500_000));
		expect(
			await figure("envelope.spent", view).compute(null, scope("b")),
		).toEqual(ars(250_000));
	});

	it("read the book's default envelope by its scope value, whatever its id is", async () => {
		const of = (id: string) =>
			figure(id, view).compute(null, scope(DEFAULT_ENVELOPE));
		expect(await of("envelope.left")).toEqual(ars(250_000));
		expect(await of("envelope.spent")).toEqual(ars(125_000));
	});

	it("sums this week over the weekly envelopes only: 1,000.50 + 250.25 = 1,250.75", async () => {
		expect(
			await figure("budget.leftThisWeek", view).compute(null, scope()),
		).toEqual(ars(125_075));
	});

	it("are unavailable without a month, never zero", async () => {
		for (const id of [
			"budget.notPlannedYet",
			"budget.moneyIn",
			"budget.leftToSpend",
			"budget.heldForOthers",
		])
			expect(await figure(id, null).compute(null, scope())).toBeNull();
		expect(
			await figure("budget.planCost", view).compute(null, scope()),
		).toBeNull();
		expect(
			await figure("budget.totalDebt", view).compute(null, scope()),
		).toBeNull();
	});

	it("do not apply where there is no such number: no budget, no limits, no weekly envelope, no envelope named", async () => {
		const plain = {
			dto: { ...view.dto, groups: [{ envelopes: [env("c", 250_000)] }] },
		} as unknown as MonthRead;
		for (const [id, month, envelopeId] of [
			["budget.leftThisWeek", null],
			["budget.leftThisWeek", plain],
			["budget.leftInLimits", null],
			["budget.leftInLimits", view],
			["envelope.left", null, "a"],
			["envelope.left", view],
			["envelope.spent", view],
		] as const)
			expect(await figure(id, month).compute(null, scope(envelopeId)), id).toBe(
				NOT_APPLICABLE,
			);
	});

	it("are unavailable with a rate missing, but only the ones the style has", async () => {
		const missing = (style: string) =>
			({
				dto: {
					...view.dto,
					book: { ...view.dto.book, style },
					incomplete: true,
				},
			}) as unknown as MonthRead;
		for (const id of [
			"budget.notPlannedYet",
			"budget.leftToSpend",
			"budget.leftThisWeek",
			"envelope.left",
		])
			expect(
				await figure(id, missing("FLEX")).compute(null, scope("a")),
				id,
			).toBeNull();
		const limits = (style: string) =>
			figure("budget.leftInLimits", missing(style)).compute(null, scope());
		expect(await limits("LIMITS")).toBeNull();
		expect(await limits("FLEX")).toBe(NOT_APPLICABLE);
	});
});
