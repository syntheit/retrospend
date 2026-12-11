import { describe, expect, it } from "vitest";
import {
	balanceStartText,
	balanceTextForType,
	readBalance,
	storedBalance,
} from "./balance";

const ars = (minor: number) => ({ minor, currency: "ARS" });
const usd = (minor: number) => ({ minor, currency: "USD" });

describe("balanceStartText", () => {
	it("a new account starts empty", () => {
		expect(balanceStartText(null, "en-US")).toBe("");
	});

	it("zero opens as 0, never as an empty field", () => {
		expect(balanceStartText({ type: "CASH", amount: usd(0) }, "en-US")).toBe(
			"0",
		);
		expect(
			balanceStartText({ type: "LIABILITY_LOAN", amount: usd(0) }, "en-US"),
		).toBe("0");
	});

	it("an overdrawn asset keeps its sign, in the page locale", () => {
		expect(
			balanceStartText({ type: "CASH", amount: usd(-5025) }, "en-US"),
		).toBe("-50.25");
		// ARS 12,345.67 below zero is -1,234,567 minor units.
		expect(
			balanceStartText({ type: "CASH", amount: ars(-1234567) }, "es-AR"),
		).toBe("-12.345,67");
	});

	it("a liability opens as the positive amount owed", () => {
		// The view reads debt negative: ARS 48,600 owed is -4,860,000.
		expect(
			balanceStartText(
				{ type: "LIABILITY_CREDIT_CARD", amount: ars(-4860000) },
				"es-AR",
			),
		).toBe("48.600");
	});
});

describe("readBalance", () => {
	it("an asset reads zero and below zero", () => {
		expect(readBalance("0", "en-US", "USD", "CASH")).toBe(0);
		expect(readBalance("-50.25", "en-US", "USD", "CASH")).toBe(-5025);
		expect(readBalance("5-10", "en-US", "USD", "INVESTMENT")).toBe(-500);
		expect(readBalance("-12.345,67", "es-AR", "ARS", "CASH")).toBe(-1234567);
	});

	it("a liability reads zero but never below it", () => {
		expect(readBalance("0", "en-US", "USD", "LIABILITY_LOAN")).toBe(0);
		expect(readBalance("-5", "en-US", "USD", "LIABILITY_LOAN")).toBeNull();
		expect(readBalance("5-10", "en-US", "USD", "LIABILITY_LOAN")).toBeNull();
		expect(readBalance("48.600", "es-AR", "ARS", "LIABILITY_CREDIT_CARD")).toBe(
			4860000,
		);
	});

	it("empty is zero only for a new account", () => {
		expect(readBalance("", "en-US", "USD", "CASH")).toBeNull();
		expect(readBalance("", "en-US", "USD", "CASH", true)).toBe(0);
		// A half-typed value is never zero.
		expect(readBalance("-", "en-US", "USD", "CASH", true)).toBeNull();
		expect(readBalance("12+", "en-US", "USD", "CASH", true)).toBeNull();
	});
});

describe("balanceTextForType", () => {
	it("an asset's leading minus does not carry to a liability", () => {
		expect(balanceTextForType("-50.25", "LIABILITY_LOAN")).toBe("50.25");
		expect(balanceTextForType("- 5", "LIABILITY_CREDIT_CARD")).toBe("5");
		expect(balanceTextForType("−5", "LIABILITY_MORTGAGE")).toBe("5");
	});

	it("anything else stays as typed", () => {
		expect(balanceTextForType("-50.25", "CASH")).toBe("-50.25");
		expect(balanceTextForType("50.25", "LIABILITY_LOAN")).toBe("50.25");
		expect(balanceTextForType("5-3", "LIABILITY_LOAN")).toBe("5-3");
		expect(balanceTextForType("", "LIABILITY_LOAN")).toBe("");
	});
});

describe("storedBalance", () => {
	it("an asset saves exactly as typed, whatever the account was", () => {
		expect(storedBalance(null, "CASH", usd(-5025))).toEqual(usd(-5025));
		expect(
			storedBalance({ type: "CASH", storedSign: 1 }, "CASH", usd(5025)),
		).toEqual(usd(5025));
		// A debt stored negative turned into an asset: the old sign is dropped.
		expect(
			storedBalance(
				{ type: "LIABILITY_LOAN", storedSign: -1 },
				"CASH",
				usd(5025),
			),
		).toEqual(usd(5025));
	});

	it("a liability keeps the sign it was stored with", () => {
		const old = { type: "LIABILITY_LOAN", storedSign: -1 } as const;
		expect(storedBalance(old, "LIABILITY_LOAN", ars(4860000))).toEqual(
			ars(-4860000),
		);
		// The Undo path hands back the view's negative owing: same stored sign.
		expect(storedBalance(old, "LIABILITY_LOAN", ars(-4860000))).toEqual(
			ars(-4860000),
		);
		expect(
			storedBalance(
				{ type: "LIABILITY_LOAN", storedSign: 1 },
				"LIABILITY_LOAN",
				ars(-4860000),
			),
		).toEqual(ars(4860000));
	});

	it("a liability that was not one before saves positive", () => {
		expect(
			storedBalance(
				{ type: "CASH", storedSign: -1 },
				"LIABILITY_LOAN",
				usd(5025),
			),
		).toEqual(usd(5025));
		expect(storedBalance(null, "LIABILITY_CREDIT_CARD", usd(5025))).toEqual(
			usd(5025),
		);
	});

	it("a liability at zero saves 0, never negative zero", () => {
		const saved = storedBalance(
			{ type: "LIABILITY_LOAN", storedSign: -1 },
			"LIABILITY_LOAN",
			usd(0),
		);
		expect(Object.is(saved.minor, 0)).toBe(true);
	});
});
