import { describe, expect, it } from "vitest";
import { type FundingRow, planFunding, ranAsLimits } from "./plan-funding";

const row = (
	id: string,
	amount: string,
	extra: Partial<FundingRow> = {},
): FundingRow => ({
	id,
	month: 202612,
	fromEnvelopeId: null,
	toEnvelopeId: "coffee",
	amount,
	kind: "PLAN_FUND",
	revertsId: null,
	...extra,
});
const coffee = (rows: FundingRow[]) =>
	planFunding(rows, 202612, "ARS").get("coffee") ?? 0;
const out = { fromEnvelopeId: "coffee", toEnvelopeId: null };

describe("planFunding", () => {
	it("nets what funding gave and took: 300 + 200 - 100 = 400", () => {
		expect(
			coffee([row("a", "300"), row("b", "200"), row("c", "100", out)]),
		).toBe(40_000);
	});

	it("leaves out a row that was undone, and the undo itself: 300 + 200 undone = 300", () => {
		expect(
			coffee([
				row("a", "300"),
				row("b", "200"),
				row("u", "200", { ...out, kind: "UNDO", revertsId: "b" }),
			]),
		).toBe(30_000);
	});

	it.each(["ASSIGN", "MOVE", "COVER", "ARCHIVE", "MIGRATION"])(
		"money by %s is no funding",
		(kind) => {
			expect(coffee([row("a", "300", { kind })])).toBe(0);
		},
	);

	it("counts one month, and each envelope alone", () => {
		const rows = [
			row("a", "300"),
			row("b", "500", { month: 202611 }),
			row("c", "70", { toEnvelopeId: "rent" }),
		];
		expect(planFunding(rows, 202612, "ARS")).toEqual(
			new Map([
				["coffee", 30_000],
				["rent", 7_000],
			]),
		);
	});
});

describe("ranAsLimits", () => {
	const none = planFunding([], 202611, "ARS");
	const ran = (
		month: number,
		planFundFrom: number | null,
		funding: ReadonlyMap<string, number> = none,
	) => ranAsLimits({ month, currentMonth: 202612, planFundFrom, funding });

	it("a book that began as Limits always did", () => {
		expect(ran(202610, null)).toBe(true);
	});

	it("a book switched in December did in December, open or closed, and not before", () => {
		expect(ran(202612, 202701)).toBe(true);
		expect(ran(202611, 202701)).toBe(false);
		expect(
			ranAsLimits({
				month: 202612,
				currentMonth: 202702,
				planFundFrom: 202701,
				funding: none,
			}),
		).toBe(true);
	});

	it("a month funded before a detour through income did, by a limit or by a pegged budget's money", () => {
		const by = (kind: string) =>
			planFunding([row("a", "300", { month: 202611, kind })], 202611, "ARS");
		expect(ran(202611, 202701, by("PLAN_FUND"))).toBe(true);
		expect(ran(202611, 202701, by("MIGRATION"))).toBe(true);
		expect(ran(202611, 202701, by("ASSIGN"))).toBe(false);
	});
});
