import { existsSync } from "node:fs";
import { join } from "node:path";
import { CURRENCY_TO_COUNTRY } from "@retrospend/domain/currency-country";
import { FLAG_CODES } from "@retrospend/domain/flag-codes";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "~/test/uiRules/paths";

const FLAG_DIR = join(REPO_ROOT, "public/images/flags");

describe("the flag drawings", () => {
	it("exist for every code a flag icon can name", () => {
		expect(FLAG_CODES.length).toBeGreaterThan(200);
		for (const code of FLAG_CODES)
			expect(existsSync(join(FLAG_DIR, `${code}.svg`)), code).toBe(true);
	});

	it("exist for the country of every currency CurrencyFlag draws", () => {
		for (const [currency, code] of Object.entries(CURRENCY_TO_COUNTRY))
			expect(existsSync(join(FLAG_DIR, `${code}.svg`)), currency).toBe(true);
	});
});
