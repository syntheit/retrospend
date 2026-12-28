import { describe, expect, it } from "vitest";
import { SEALED_TABLES } from "./inventory";
import {
	completeRecord,
	fromWireRow,
	recordKey,
	toWireRow,
	type WireRow,
	WireValueError,
} from "./row-wire";

/** A decimal.js stand-in: what matters is `toFixed()`. */
const decimal = (text: string) => ({ toFixed: () => text });

const rate = {
	id: "r1",
	userId: "u1",
	exchangeRateId: "x1",
	order: 2,
	createdAt: new Date("2026-03-04T05:06:07.008Z"),
};

const user = (monthlyIncome: unknown) => ({
	id: "u1",
	monthlyIncome,
	monthlyIncomeCurrency: "ARS",
	defaultAccounts: { ARS: "a1", nested: [1, null, "x"] },
});

describe("a record of an app from before a column", () => {
	const book = (row: WireRow) => ({ table: "BudgetBook" as const, row });

	it("gets the column's empty value, and one that has it is left as it is", () => {
		expect(completeRecord(book({ id: "b", mood: 1 }))).toEqual(
			book({ id: "b", mood: 1, leftProjects: null }),
		);
		const whole = book({ id: "b", leftProjects: { seen: {} } });
		expect(completeRecord(whole)).toBe(whole);
		const other = { table: "Category" as const, row: { id: "c" } };
		expect(completeRecord(other)).toBe(other);
	});

	it("is only for columns that can be empty", () => {
		for (const [model, spec] of Object.entries(SEALED_TABLES))
			for (const column of Object.keys("added" in spec ? spec.added : {}))
				expect(
					(spec.columns as Record<string, string>)[column],
					`${model}.${column}`,
				).toMatch(/\?$/);
	});
});

describe("the wire form of a sealed row", () => {
	it("writes one text per value: a decimal without zeros at its end, an instant in UTC", () => {
		expect(toWireRow("ExchangeRateFavorite", rate)).toEqual({
			...rate,
			createdAt: "2026-03-04T05:06:07.008Z",
		});
		for (const [given, text] of [
			[decimal("12.50"), "12.5"],
			["12.50", "12.5"],
			["1200", "1200"],
			["1200.00", "1200"],
			["0.10", "0.1"],
			["-0.00", "0"],
			["-3.05", "-3.05"],
		])
			expect(toWireRow("User", user(given)).monthlyIncome).toBe(text);
	});

	it("comes out the same when it goes in again, and turns back into stored values", () => {
		const wire = toWireRow("User", user("1500.25"));
		expect(toWireRow("User", wire)).toEqual(wire);
		expect(
			fromWireRow(
				"ExchangeRateFavorite",
				toWireRow("ExchangeRateFavorite", rate),
			),
		).toEqual(rate);
		const value: WireRow = {
			bookId: "b1",
			key: "k",
			minor: "9007199254740993",
			rateDate: "2026-01-02T00:00:00.000Z",
			approximate: false,
			createdAt: "2026-01-02T03:04:05.006Z",
		};
		expect(fromWireRow("BudgetRowValue", value)).toMatchObject({
			minor: 9007199254740993n,
			rateDate: new Date("2026-01-02T00:00:00.000Z"),
		});
	});

	it("refuses what the column cannot hold, and never prints the value", () => {
		const bad: [string, () => unknown][] = [
			["more places than the scale", () => toWireRow("User", user("1.005"))],
			["a number for a decimal", () => toWireRow("User", user(12.5))],
			["an exponent", () => toWireRow("User", user("1e3"))],
			[
				"a missing column",
				() => toWireRow("User", { ...user(null), defaultAccounts: undefined }),
			],
			[
				"null in a required column",
				() => toWireRow("ExchangeRateFavorite", { ...rate, order: null }),
			],
			[
				"a half integer",
				() => toWireRow("ExchangeRateFavorite", { ...rate, order: 1.5 }),
			],
			[
				"no date",
				() => toWireRow("ExchangeRateFavorite", { ...rate, createdAt: "x" }),
			],
		];
		for (const [why, run] of bad) expect(run, why).toThrow(WireValueError);
		try {
			toWireRow("User", user("98765.4321"));
		} catch (error) {
			expect(String(error)).toContain("User.monthlyIncome");
			expect(String(error)).not.toContain("98765");
		}
	});

	it("names a record by its table and whole primary key", () => {
		expect(
			recordKey({
				table: "BudgetRowValue",
				row: { bookId: "b1", key: "k|1" },
			}),
		).toEqual(["BudgetRowValue", "b1", "k|1"]);
		expect(() => recordKey({ table: "Expense", row: {} })).toThrow(
			WireValueError,
		);
	});
});
