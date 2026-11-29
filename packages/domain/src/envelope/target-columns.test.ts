import { describe, expect, it } from "vitest";
import { EnvelopeError } from "./errors";
import {
	checkTargetShape,
	KIND_FOR,
	type TargetInputShape,
	targetColumnValues,
} from "./target-columns";

/**
 * The columns a target is stored as, by hand: minor units divided by the
 * currency's own decimals (ARS 2, JPY 0, KWD 3), written as a decimal string
 * with no trailing zeros (the form the sync rows send). A rule that rounded to
 * two places or kept trailing zeros would split these vectors.
 */
describe("targetColumnValues", () => {
	const monthly = (
		amountMinor: number,
		currency?: string,
	): TargetInputShape => ({
		kind: "MONTHLY",
		amountMinor,
		mode: "REFILL",
		cadence: "MONTH",
		currency,
	});

	it("an ARS amount in an ARS book: minor / 100, no currency kept", () => {
		expect(targetColumnValues(monthly(150_000), "ARS", 202611)).toEqual({
			targetCurrency: null,
			targetStartMonth: 202611,
			targetAmount: "1500",
			targetMode: "REFILL",
			targetCadence: "MONTH",
		});
		// 150_050 minor is 1500.50: the half is kept, the trailing zero is not.
		expect(
			targetColumnValues(monthly(150_050), "ARS", 202611).targetAmount,
		).toBe("1500.5");
	});

	it("a JPY amount (no decimals) in an ARS book: 1500 minor is 1500, and the currency stays JPY", () => {
		expect(
			targetColumnValues(monthly(1_500, "JPY"), "ARS", 202611),
		).toMatchObject({ targetAmount: "1500", targetCurrency: "JPY" });
	});

	it("a KWD amount (three decimals): 1500 minor is 1.5, never 15", () => {
		expect(
			targetColumnValues(monthly(1_500, "KWD"), "ARS", 202611),
		).toMatchObject({ targetAmount: "1.5", targetCurrency: "KWD" });
	});

	it("the book currency named as the target's own is not kept as a foreign one", () => {
		expect(
			targetColumnValues(monthly(150_000, "ARS"), "ARS", 202611).targetCurrency,
		).toBeNull();
	});

	it("a bill: the amount, the due day as UTC midnight and the repeat", () => {
		expect(
			targetColumnValues(
				{
					kind: "BILL",
					amountMinor: 1_200_000,
					dueDate: "2026-12-20",
					repeat: "QUARTERLY",
				},
				"ARS",
				202611,
			),
		).toEqual({
			targetCurrency: null,
			targetStartMonth: 202611,
			targetAmount: "12000",
			targetDueDate: new Date("2026-12-20T00:00:00.000Z"),
			targetRepeat: "QUARTERLY",
		});
	});

	it("a savings goal: amount and monthly each in their own decimals, an absent one is null", () => {
		expect(
			targetColumnValues(
				{
					kind: "SAVINGS",
					amountMinor: 5_000_000,
					monthlyMinor: 250_000,
					dueDate: undefined,
				},
				"ARS",
				202611,
			),
		).toEqual({
			targetCurrency: null,
			targetStartMonth: 202611,
			targetAmount: "50000",
			targetDueDate: null,
			targetMonthlyAmount: "2500",
		});
		expect(
			targetColumnValues(
				{ kind: "SAVINGS", monthlyMinor: 1_500, currency: "KWD" },
				"ARS",
				1,
			),
		).toMatchObject({ targetAmount: null, targetMonthlyAmount: "1.5" });
	});

	it("a bill that follows a template or a debt takes the id and the month, nothing else", () => {
		expect(
			targetColumnValues({ kind: "BILL_TEMPLATE", templateId: "t1" }, "ARS", 7),
		).toEqual({ targetTemplateId: "t1", targetStartMonth: 7 });
		expect(
			targetColumnValues(
				{ kind: "BILL_LIABILITY", liabilityId: "l1" },
				"ARS",
				7,
			),
		).toEqual({ targetLiabilityId: "l1", targetStartMonth: 7 });
	});

	it("no target writes no columns", () => {
		expect(targetColumnValues(undefined, "ARS", 202611)).toEqual({});
	});
});

describe("checkTargetShape", () => {
	const refused = (kind: string, target: TargetInputShape | null) => {
		try {
			checkTargetShape(kind, target);
		} catch (error) {
			expect(error).toBeInstanceOf(EnvelopeError);
			expect((error as EnvelopeError).code).toBe("INVALID");
			return (error as EnvelopeError).message;
		}
		return null;
	};
	const savings = (t: Partial<TargetInputShape & { kind: "SAVINGS" }>) =>
		({ kind: "SAVINGS", ...t }) as TargetInputShape;

	it("names the envelope kind each target needs", () => {
		expect(KIND_FOR).toEqual({
			MONTHLY: "MONTHLY",
			BILL: "BILL",
			BILL_TEMPLATE: "BILL",
			BILL_LIABILITY: "BILL",
			SAVINGS: "SAVINGS",
		});
		expect(
			refused("BILL", {
				kind: "MONTHLY",
				amountMinor: 1,
				mode: "REFILL",
				cadence: "MONTH",
			}),
		).toBe("a MONTHLY target needs a MONTHLY envelope");
	});

	it("no target: only a Monthly or No target envelope may have none", () => {
		expect(refused("NONE", null)).toBeNull();
		expect(refused("MONTHLY", null)).toBeNull();
		expect(refused("BILL", null)).toBe("a bill or a goal needs a target");
		expect(refused("SAVINGS", null)).toBe("a bill or a goal needs a target");
	});

	it("a savings goal sets any two of amount, date and monthly, or the amount alone", () => {
		for (const ok of [
			savings({ amountMinor: 1, dueDate: "2027-01-01" }),
			savings({ amountMinor: 1, monthlyMinor: 1 }),
			savings({ monthlyMinor: 1, dueDate: "2027-01-01" }),
			savings({ amountMinor: 1 }),
		])
			expect(refused("SAVINGS", ok), JSON.stringify(ok)).toBeNull();
		for (const bad of [
			savings({}),
			savings({ monthlyMinor: 1 }),
			savings({ dueDate: "2027-01-01" }),
			savings({ amountMinor: 1, monthlyMinor: 1, dueDate: "2027-01-01" }),
		])
			expect(refused("SAVINGS", bad), JSON.stringify(bad)).toMatch(
				/any two of amount, date and monthly/,
			);
	});

	it("reads nothing but its arguments: a template or a debt id passes the shape check whatever it points at", () => {
		expect(
			refused("BILL", { kind: "BILL_TEMPLATE", templateId: "x" }),
		).toBeNull();
		expect(
			refused("BILL", { kind: "BILL_LIABILITY", liabilityId: "x" }),
		).toBeNull();
	});
});
