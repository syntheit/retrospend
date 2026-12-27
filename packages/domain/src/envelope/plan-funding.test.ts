import { describe, expect, it } from "vitest";
import { type FundingRow, planFunding } from "./plan-funding";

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
