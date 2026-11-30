/**
 * The month key rule is written twice because the contract cannot import the
 * domain (the dependency graph has no edge from api-contract to domain):
 * `isMonthKey` (domain) and `monthKeySchema` (api-contract). This holds them
 * equal over every key near the bounds, every month number, and the values
 * that are not integers.
 */
import { monthKeySchema } from "@retrospend/api-contract/budget";
import { isMonthKey } from "@retrospend/domain/envelope/month-key";
import { describe, expect, it } from "vitest";

describe("the month key rule, domain against contract", () => {
	it("agrees on every month of every year around the bounds, and on non-keys", () => {
		const keys: unknown[] = [];
		for (const year of [1899, 1900, 1901, 2026, 2999, 3000])
			for (let month = 0; month <= 13; month++) keys.push(year * 100 + month);
		keys.push(0, -202611, 190000, 190001, 299912, 299913, 1.5, 202611.5);
		keys.push(Number.NaN, Number.POSITIVE_INFINITY, "202611", null, undefined);
		const accepted = new Set<unknown>();
		for (const k of keys) {
			const contract = monthKeySchema.safeParse(k).success;
			expect(isMonthKey(k), String(k)).toBe(contract);
			if (contract) accepted.add(k);
		}
		// The sweep holds four real years (1900, 1901, 2026, 2999) of 12 months each.
		expect(accepted.size).toBe(4 * 12);
	});
});
