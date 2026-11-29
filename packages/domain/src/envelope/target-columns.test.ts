import { describe, expect, it } from "vitest";
import { EnvelopeError } from "./errors";
import {
	checkTargetEnvelope,
	checkTargetReferences,
	checkTargetShape,
	KIND_FOR,
	LIABILITY_TYPES,
	leftoverDefault,
	NO_TARGET,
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

describe("what an envelope's own state allows a target to be", () => {
	const plain = { id: "e", wealthAccountId: null };

	it("Everything else is a Monthly or No target envelope", () => {
		for (const kind of ["MONTHLY", "NONE"])
			expect(() => checkTargetEnvelope(plain, "e", kind)).not.toThrow();
		for (const kind of ["BILL", "SAVINGS"])
			expect(() => checkTargetEnvelope(plain, "e", kind)).toThrow(
				"Everything else is a Monthly or No target envelope",
			);
		// Another envelope is not the default.
		expect(() => checkTargetEnvelope(plain, "other", "BILL")).not.toThrow();
	});

	it("an envelope linked to a Wealth account stays a savings goal", () => {
		const linked = { id: "e", wealthAccountId: "acc" };
		expect(() => checkTargetEnvelope(linked, null, "SAVINGS")).not.toThrow();
		for (const kind of ["MONTHLY", "BILL", "NONE"])
			expect(() => checkTargetEnvelope(linked, null, kind)).toThrow(
				"an envelope linked to a Wealth account stays a savings goal",
			);
	});
});

describe("the debt and the recurring expense a bill follows", () => {
	const template: TargetInputShape = { kind: "BILL_TEMPLATE", templateId: "t" };
	const liability: TargetInputShape = {
		kind: "BILL_LIABILITY",
		liabilityId: "a",
	};
	const none = { liability: null, template: null };
	const MESSAGE =
		"a bill follows a recurring expense that repeats monthly, quarterly or yearly";

	it("a template must be there, OUT, and repeat monthly, quarterly or yearly", () => {
		for (const frequency of ["MONTHLY", "QUARTERLY", "YEARLY"])
			expect(() =>
				checkTargetReferences(template, {
					...none,
					template: { direction: "OUT", frequency },
				}),
			).not.toThrow();
		for (const row of [
			null,
			{ direction: "OUT", frequency: "WEEKLY" },
			{ direction: "OUT", frequency: "BIWEEKLY" },
			{ direction: "IN", frequency: "MONTHLY" },
		])
			expect(() =>
				checkTargetReferences(template, { ...none, template: row }),
			).toThrow(MESSAGE);
	});

	it("a debt must be one of the liability account types", () => {
		for (const type of LIABILITY_TYPES)
			expect(() =>
				checkTargetReferences(liability, { ...none, liability: { type } }),
			).not.toThrow();
		for (const row of [null, { type: "CASH" }, { type: "INVESTMENT" }])
			expect(() =>
				checkTargetReferences(liability, { ...none, liability: row }),
			).toThrow("a bill follows one of your debts");
	});

	it("a target that follows neither has nothing to check", () => {
		expect(() =>
			checkTargetReferences(
				{ kind: "SAVINGS", amountMinor: 1 },
				{ liability: null, template: null },
			),
		).not.toThrow();
		expect(() => checkTargetReferences(null, none)).not.toThrow();
	});
});

describe("the columns a replaced target starts from", () => {
	it("every target column cleared, the mode and cadence at their defaults", () => {
		expect(NO_TARGET).toEqual({
			targetAmount: null,
			targetMode: "REFILL",
			targetCadence: "MONTH",
			targetMonthlyAmount: null,
			targetCurrency: null,
			targetDueDate: null,
			targetRepeat: null,
			targetTemplateId: null,
			targetLiabilityId: null,
			targetStartMonth: null,
		});
	});

	it("a Monthly envelope takes the style's leftover default: Limits starts fresh each month", () => {
		expect(leftoverDefault("LIMITS")).toBe("RETURN");
		for (const style of ["FLEX", "EVERY_DOLLAR", "SAVE_FIRST", "WEEKLY"])
			expect(leftoverDefault(style)).toBe("CARRY");
	});
});
