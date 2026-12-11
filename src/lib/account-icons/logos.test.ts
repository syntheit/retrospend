import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FLAG_CODES } from "@retrospend/domain/flag-codes";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "~/test/uiRules/paths";
import {
	BRANDS,
	brandBySlug,
	LOGOS,
	logoCountry,
	logosForPicker,
} from "./index";

const DIR = join(REPO_ROOT, "public/images/account-logos");
const titles = (home: string, n: number) =>
	logosForPicker(home)
		.slice(0, n)
		.map((l) => l.title);

describe("the full-color logo set", () => {
	it("has a file for every row and a row for every file", () => {
		// Every entry counts, so a stray file or folder breaks the agreement.
		const files = readdirSync(DIR)
			.map((f) => f.replace(/\.svg$/, ""))
			.sort();
		expect(files.length).toBeGreaterThan(50);
		expect(LOGOS.map((l) => l.slug).sort()).toEqual(files);
		for (const l of LOGOS)
			expect(existsSync(join(DIR, `${l.slug}.svg`))).toBe(true);
	});

	it("names a source and a license for every logo, and a country that has a flag", () => {
		for (const l of LOGOS) {
			expect(l.sourceUrl, l.slug).toMatch(/^https:\/\/\S+$/);
			expect(l.license.length, l.slug).toBeGreaterThan(10);
			expect(l.title, l.slug).not.toBe("");
			expect(l.countries.length, l.slug).toBeGreaterThan(0);
			for (const c of l.countries) expect(FLAG_CODES, l.slug).toContain(c);
			expect(typeof l.darkInk, l.slug).toBe("boolean");
			expect(typeof l.lightInk, l.slug).toBe("boolean");
		}
	});

	it("is sorted by title and keeps every slug unique across both sets", () => {
		const slugs = [...BRANDS, ...LOGOS].map((m) => m.slug);
		expect(new Set(slugs).size).toBe(slugs.length);
		for (const l of LOGOS)
			expect(slugs.filter((s) => s === l.slug)).toHaveLength(1);
		const sorted = [...LOGOS].sort((a, b) =>
			a.title.localeCompare(b.title, "en", { sensitivity: "base" }),
		);
		expect(LOGOS.map((l) => l.slug)).toEqual(sorted.map((l) => l.slug));
		expect(
			readFileSync(join(REPO_ROOT, "src/lib/account-icons/logos.json"), "utf8"),
		).toMatch(/\n$/);
	});

	it("draws a logo from its own file, with the themes it vanishes in", () => {
		expect(brandBySlug("ally")).toEqual({
			type: "color",
			slug: "ally",
			title: "Ally",
			file: "/images/account-logos/ally.svg",
			darkInk: true,
			lightInk: false,
		});
		expect(brandBySlug("commonwealthbank")).toMatchObject({
			darkInk: false,
			lightInk: true,
		});
		expect(brandBySlug("bancogalicia")).toMatchObject({
			darkInk: false,
			lightInk: false,
		});
	});
});

describe("logosForPicker", () => {
	it("lists every mark, mono and color, once", () => {
		const all = logosForPicker("USD");
		expect(all).toHaveLength(BRANDS.length + LOGOS.length);
		expect(new Set(all.map((l) => l.slug)).size).toBe(all.length);
	});

	it("puts the home currency's country first, each part by title (ARS)", () => {
		expect(titles("ARS", 10)).toEqual([
			"Banco Ciudad",
			"Banco de la Nación Argentina",
			"Banco Galicia",
			"Banco Hipotecario",
			"Banco Macro",
			"Banco Provincia",
			"Banco Supervielle",
			"Itaú",
			"Santander",
			"Ualá",
		]);
		expect(logosForPicker("ARS")[10]?.countries).not.toContain("ar");
	});

	it("puts every logo used in a euro country first for a EUR home", () => {
		expect(titles("EUR", 7)).toEqual([
			"Banque Populaire",
			"BoursoBank",
			"Crédit Mutuel",
			"La Banque Postale",
			"LCL",
			"Santander",
			"Société Générale",
		]);
		// Poland and Britain do not use the euro: a logo used only there is not promoted.
		const rest = logosForPicker("EUR").slice(7);
		expect(
			rest.every((l) =>
				l.countries.every(
					(c) => !["fr", "de", "es", "pt", "it", "be"].includes(c),
				),
			),
		).toBe(true);
	});

	it("keeps the plain order for a home with no country", () => {
		const plain = titles("BTC", 3);
		expect(plain).toEqual(titles("ZZZ", 3));
		expect(plain).toEqual(
			[...logosForPicker("USD")]
				.sort((a, b) =>
					a.title.localeCompare(b.title, "en", { sensitivity: "base" }),
				)
				.slice(0, 3)
				.map((l) => l.title),
		);
	});

	it("names the home country on a logo used in several, else its main one", () => {
		const santander =
			LOGOS.find((l) => l.slug === "santander")?.countries ?? [];
		expect(santander[0]).toBe("ar");
		expect(logoCountry(santander, "EUR")).toBe("es");
		expect(logoCountry(santander, "GBP")).toBe("gb");
		expect(logoCountry(santander, "BTC")).toBe("ar");
		expect(logoCountry([], "USD")).toBeNull();
	});
});
