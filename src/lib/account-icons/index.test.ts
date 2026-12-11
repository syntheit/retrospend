import { ACCOUNT_GLYPHS } from "@retrospend/api-contract/accounts";
import { describe, expect, it } from "vitest";
import { GLYPH_ICONS } from "./glyphs";
import {
	BRANDS,
	brandBySlug,
	brandUsesOwnColor,
	iconOf,
	isAccountIcon,
	markOf,
	monogramLetter,
} from "./index";

describe("bundled logos", () => {
	it("ships the common finance brands, each with a path and a six digit color", () => {
		for (const slug of [
			"revolut",
			"wise",
			"paypal",
			"n26",
			"mercadopago",
			"nubank",
			"binance",
			"coinbase",
		]) {
			expect(brandBySlug(slug), slug).toBeDefined();
		}
		for (const b of BRANDS) {
			expect(b.hex).toMatch(/^[0-9A-F]{6}$/i);
			expect(b.path.length).toBeGreaterThan(20);
		}
	});

	it("has no Argentine bank marks among the Simple Icons: the bank logos are files", () => {
		for (const slug of ["galicia", "santander", "bbva", "macro"]) {
			expect(BRANDS.some((b) => b.slug === slug)).toBe(false);
		}
		expect(brandBySlug("santander")?.type).toBe("color");
		expect(brandBySlug("revolut")?.type).toBe("mono");
	});

	it("ships the payment marks the owner asked for", () => {
		for (const slug of ["cocos", "lydia", "pix", "stripe", "square", "sumup"])
			expect(brandBySlug(slug)?.type, slug).toBe("mono");
	});

	it("has no duplicate slugs", () => {
		expect(new Set(BRANDS.map((b) => b.slug)).size).toBe(BRANDS.length);
	});
});

describe("isAccountIcon", () => {
	it("accepts a known logo, a palette slot and an upload path", () => {
		expect(isAccountIcon("BRAND", "revolut")).toBe(true);
		expect(isAccountIcon("MONOGRAM", "avatar-3")).toBe(true);
		expect(isAccountIcon("IMAGE", "accounts/abc123-1730000000000.webp")).toBe(
			true,
		);
	});

	it("accepts a full-color logo's slug and reads a removed slug as none", () => {
		expect(isAccountIcon("BRAND", "bancogalicia")).toBe(true);
		expect(iconOf({ iconKind: "BRAND", iconValue: "bancogalicia" })).toEqual({
			kind: "BRAND",
			value: "bancogalicia",
		});
		expect(iconOf({ iconKind: "BRAND", iconValue: "banrisul" })).toBeNull();
		expect(iconOf({ iconKind: "BRAND", iconValue: "gone-logo" })).toBeNull();
	});

	it("refuses anything else", () => {
		expect(isAccountIcon("BRAND", "nope")).toBe(false);
		expect(isAccountIcon("MONOGRAM", "red")).toBe(false);
		expect(isAccountIcon("MONOGRAM", "avatar-9")).toBe(false);
		expect(isAccountIcon("IMAGE", "accounts/../etc/passwd")).toBe(false);
		expect(isAccountIcon("IMAGE", "avatars/x.webp")).toBe(false);
		expect(isAccountIcon("IMAGE", "https://example.com/x.webp")).toBe(false);
		expect(isAccountIcon("OTHER", "revolut")).toBe(false);
		expect(isAccountIcon(null, null)).toBe(false);
	});
});

describe("monogramLetter", () => {
	it("is the first letter or digit, upper case", () => {
		expect(monogramLetter("  banco galicia")).toBe("B");
		expect(monogramLetter("ñandú")).toBe("Ñ");
		expect(monogramLetter("2nd fund")).toBe("2");
		expect(monogramLetter("- - -")).toBe("?");
	});
});

describe("brandUsesOwnColor", () => {
	it("keeps mid colors and swaps near black and near white for the text color", () => {
		expect(brandUsesOwnColor("0075EB")).toBe(true);
		expect(brandUsesOwnColor("000000")).toBe(false);
		expect(brandUsesOwnColor("FFFFFF")).toBe(false);
	});
});

describe("glyph and flag icons", () => {
	it("accept a listed glyph and a listed flag, the euro's included", () => {
		expect(isAccountIcon("GLYPH", "car")).toBe(true);
		expect(isAccountIcon("GLYPH", "piggy-bank")).toBe(true);
		expect(isAccountIcon("FLAG", "ar")).toBe(true);
		expect(isAccountIcon("FLAG", "eu")).toBe(true);
	});

	it("refuse a glyph that is not listed", () => {
		expect(isAccountIcon("GLYPH", "Car")).toBe(false);
		expect(isAccountIcon("GLYPH", "rocket")).toBe(false);
		expect(isAccountIcon("GLYPH", "../car")).toBe(false);
	});

	it("refuse a flag that is not a country code, in exactly this case", () => {
		expect(isAccountIcon("FLAG", "artsakh")).toBe(false);
		expect(isAccountIcon("FLAG", "xx")).toBe(false);
		expect(isAccountIcon("FLAG", "../x")).toBe(false);
		expect(isAccountIcon("FLAG", "EU")).toBe(false);
		expect(isAccountIcon("FLAG", "AR")).toBe(false);
	});

	it("read as none when the app cannot draw them", () => {
		expect(iconOf({ iconKind: "GLYPH", iconValue: "rocket" })).toBeNull();
		expect(iconOf({ iconKind: "FLAG", iconValue: "artsakh" })).toBeNull();
		expect(iconOf({ iconKind: "GLYPH", iconValue: "car" })).toEqual({
			kind: "GLYPH",
			value: "car",
		});
		expect(iconOf({ iconKind: "FLAG", iconValue: "eu" })).toEqual({
			kind: "FLAG",
			value: "eu",
		});
	});

	it("have a drawing for every glyph slug and no other", () => {
		expect(Object.keys(GLYPH_ICONS).sort()).toEqual([...ACCOUNT_GLYPHS].sort());
	});
});

describe("markOf", () => {
	const stored = { kind: "BRAND", value: "revolut" } as const;

	it("a stored icon wins over every default", () => {
		for (const [type, currency] of [
			["VEHICLE", "USD"],
			["CASH", "ARS"],
			["CASH", "BTC"],
		] as const)
			expect(markOf({ icon: stored, type, currency })).toEqual(stored);
	});

	it("a vehicle shows a car, in any currency", () => {
		expect(markOf({ type: "VEHICLE", currency: "ARS" })).toEqual({
			kind: "GLYPH",
			value: "car",
		});
	});

	it("real estate keeps its type glyph", () => {
		expect(markOf({ type: "REAL_ESTATE", currency: "USD" })).toBeNull();
	});

	it("cash shows its currency's flag, the euro's included", () => {
		expect(markOf({ type: "CASH", currency: "ARS" })).toEqual({
			kind: "FLAG",
			value: "ar",
		});
		expect(markOf({ type: "CASH", currency: "EUR" })).toEqual({
			kind: "FLAG",
			value: "eu",
		});
	});

	it("cash in a crypto currency or one with no flag keeps its glyph", () => {
		expect(markOf({ type: "CASH", currency: "BTC" })).toBeNull();
		expect(markOf({ type: "CASH", currency: "XAU" })).toBeNull();
		// Its first two letters read "zz", which has no flag file.
		expect(markOf({ type: "CASH", currency: "ZZZ" })).toBeNull();
	});

	it("an investment in pesos keeps its glyph", () => {
		expect(markOf({ type: "INVESTMENT", currency: "ARS" })).toBeNull();
	});

	it("without a type it keeps the glyph", () => {
		expect(markOf({ currency: "ARS" })).toBeNull();
	});
});
