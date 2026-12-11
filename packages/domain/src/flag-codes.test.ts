import { describe, expect, it } from "vitest";
import { CURRENCY_TO_COUNTRY } from "./currency-country";
import {
	countryName,
	countryUnderFlag,
	currenciesOfFlag,
	FLAG_CODES,
	flagCodeForCurrency,
	isFlagCode,
} from "./flag-codes";

describe("FLAG_CODES", () => {
	it("is lower case ISO codes and eu, with no repeats", () => {
		for (const code of FLAG_CODES) expect(code).toMatch(/^[a-z]{2}$/);
		expect(new Set(FLAG_CODES).size).toBe(FLAG_CODES.length);
		expect(isFlagCode("eu")).toBe(true);
	});

	it("leaves out what is not a country today", () => {
		// Placeholder, Yugoslavia, Netherlands Antilles, Sark, Kosovo (not ISO).
		for (const code of ["xx", "yu", "an", "cq", "xk", "artsakh", "AR"])
			expect(isFlagCode(code), code).toBe(false);
	});

	it("covers every country a listed currency maps to", () => {
		const missing = Object.values(CURRENCY_TO_COUNTRY).filter(
			(code) => !isFlagCode(code),
		);
		expect(missing).toEqual([]);
	});
});

describe("flagCodeForCurrency", () => {
	it("maps a currency to its country's flag", () => {
		expect(flagCodeForCurrency("ARS")).toBe("ar");
		expect(flagCodeForCurrency("eur")).toBe("eu");
		expect(flagCodeForCurrency("USD")).toBe("us");
	});

	it("gives none for crypto, a commodity or a code with no flag", () => {
		expect(flagCodeForCurrency("BTC")).toBeNull();
		expect(flagCodeForCurrency("XAU")).toBeNull();
		// First two letters would read "zz", which has no flag.
		expect(flagCodeForCurrency("ZZZ")).toBeNull();
	});
});

describe("currenciesOfFlag", () => {
	it("names the currencies a flag stands for", () => {
		expect(currenciesOfFlag("ar")).toEqual(["ARS"]);
		expect(currenciesOfFlag("eu")).toEqual(["EUR"]);
		expect(currenciesOfFlag("us")).toContain("USD");
	});

	it("only offers a currency whose country is a listed flag, never crypto", () => {
		const all = FLAG_CODES.flatMap((code) =>
			currenciesOfFlag(code).map((currency) => [code, currency] as const),
		);
		expect(all.length).toBeGreaterThan(30);
		for (const [code, currency] of all)
			expect(flagCodeForCurrency(currency), currency).toBe(code);
		expect(all.map(([, currency]) => currency)).not.toContain("BTC");
		expect(currenciesOfFlag("zz")).toEqual([]);
	});
});

describe("countryName", () => {
	it("names a country in the reader's language", () => {
		expect(countryName("ar", "en")).toBe("Argentina");
		expect(countryName("de", "es-AR")).toBe("Alemania");
		expect(countryName("eu", "en")).toBe("European Union");
	});

	it("an unknown code or locale still answers", () => {
		expect(countryName("zzz", "en")).toBe("ZZZ");
		expect(countryName("ar", "not a locale!")).toBe("AR");
	});
});

describe("countryUnderFlag", () => {
	it("is the flag's own country, and every euro country under eu", () => {
		expect(countryUnderFlag("ar", "ar")).toBe(true);
		expect(countryUnderFlag("ar", "br")).toBe(false);
		expect(countryUnderFlag("eu", "fr")).toBe(true);
		expect(countryUnderFlag("eu", "de")).toBe(true);
		expect(countryUnderFlag("eu", "eu")).toBe(true);
	});

	it("leaves out countries that do not use the euro, even in the EU", () => {
		expect(countryUnderFlag("eu", "pl")).toBe(false);
		expect(countryUnderFlag("eu", "gb")).toBe(false);
		expect(countryUnderFlag("us", "fr")).toBe(false);
	});
});
