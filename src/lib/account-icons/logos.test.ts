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
import { inkOf } from "./logo-ink";

const DIR = join(REPO_ROOT, "public/images/account-logos");
const titles = (home: string, n: number) =>
	logosForPicker(home)
		.slice(0, n)
		.map((l) => l.title);

describe("the full-color logo set", () => {
	it("has a file for every row and a row for every file", () => {
		// Every entry counts, so a stray file or folder breaks the agreement.
		const files = readdirSync(DIR).sort();
		expect(files.length).toBeGreaterThan(50);
		const expected = LOGOS.flatMap((l) => [
			`${l.slug}.${l.format}`,
			...(l.darkFile ? [l.darkFile] : []),
		]).sort();
		expect(expected).toEqual(files);
		for (const f of expected) expect(existsSync(join(DIR, f))).toBe(true);
	});

	it("names each file by its slug: a format of svg or png, a dark file only as <slug>-dark.svg", () => {
		for (const l of LOGOS) {
			expect(["svg", "png"], l.slug).toContain(l.format);
			if (l.darkFile !== undefined)
				expect(l.darkFile).toBe(`${l.slug}-dark.svg`);
		}
	});

	it("names a source and a license for every logo, and only countries that have a flag", () => {
		for (const l of LOGOS) {
			expect(l.sourceUrl, l.slug).toMatch(/^https:\/\/\S+$/);
			expect(l.license.length, l.slug).toBeGreaterThan(10);
			expect(l.title, l.slug).not.toBe("");
			if (l.fileUrl !== undefined)
				expect(l.fileUrl, l.slug).toMatch(/^https:\/\/\S+$/);
			if (l.edited !== undefined)
				expect(l.edited.length, l.slug).toBeGreaterThan(10);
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

	it("keeps the ink flags the files give, so a replaced file cannot keep stale ones", async () => {
		const read = (name: string) =>
			name.endsWith(".png")
				? readFileSync(join(DIR, name))
				: readFileSync(join(DIR, name), "utf8");
		for (const l of LOGOS) {
			const main = await inkOf(read(`${l.slug}.${l.format}`));
			// The dark theme shows the dark file when there is one.
			const dark = l.darkFile ? await inkOf(read(l.darkFile)) : main;
			expect({
				slug: l.slug,
				darkInk: l.darkInk,
				lightInk: l.lightInk,
			}).toEqual({
				slug: l.slug,
				darkInk: dark.darkInk,
				lightInk: main.lightInk,
			});
		}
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
		expect(brandBySlug("fidelity")).toMatchObject({
			file: "/images/account-logos/fidelity.png",
		});
		expect(brandBySlug("bankofamerica")).toMatchObject({
			file: "/images/account-logos/bankofamerica.svg",
			darkFile: "/images/account-logos/bankofamerica-dark.svg",
		});
		expect(brandBySlug("ally")).not.toHaveProperty("darkFile");
		expect(brandBySlug("bancogalicia")).toMatchObject({
			darkInk: false,
			lightInk: false,
		});
	});
});

describe("inkOf", () => {
	const box = (inner: string) =>
		`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">${inner}</svg>`;

	it("flags ink that vanishes in a theme, and no other", async () => {
		expect(
			await inkOf(box(`<rect width="100" height="100" fill="#000"/>`)),
		).toEqual({
			darkInk: true,
			lightInk: false,
		});
		expect(
			await inkOf(box(`<rect width="100" height="100" fill="#fff"/>`)),
		).toEqual({
			darkInk: false,
			lightInk: true,
		});
		expect(
			await inkOf(box(`<rect width="100" height="100" fill="#0075eb"/>`)),
		).toEqual({
			darkInk: false,
			lightInk: false,
		});
	});

	it("keeps a color that is only low contrast: 1.92:1 on the dark tile is under the 2:1 it once used, over 1.6:1", async () => {
		expect(
			await inkOf(box(`<rect width="100" height="100" fill="#4840bb"/>`)),
		).toEqual({
			darkInk: false,
			lightInk: false,
		});
	});

	it("counts ink by area: a logo mostly visible keeps its colors", async () => {
		// 40% black, 60% blue, on a ground left transparent (so it is no backdrop): under the 55% line.
		const ink = await inkOf(
			box(
				`<rect width="40" height="50" fill="#000"/><rect x="40" width="60" height="50" fill="#0075eb"/>`,
			),
		);
		expect(ink.darkInk).toBe(false);
		// 70% black: over the line.
		expect(
			(
				await inkOf(
					box(
						`<rect width="70" height="50" fill="#000"/><rect x="70" width="30" height="50" fill="#0075eb"/>`,
					),
				)
			).darkInk,
		).toBe(true);
	});

	it("leaves a logo with an opaque backdrop as it is", async () => {
		expect(
			await inkOf(
				box(
					`<rect width="100" height="100" fill="#000"/><rect x="35" y="35" width="30" height="30" fill="#fff"/>`,
				),
			),
		).toEqual({ darkInk: false, lightInk: false });
	});
});

describe("logosForPicker", () => {
	it("lists every mark, mono and color, once", () => {
		const all = logosForPicker("USD");
		expect(all).toHaveLength(BRANDS.length + LOGOS.length);
		expect(new Set(all.map((l) => l.slug)).size).toBe(all.length);
	});

	it("puts the home currency's country first, each part by title (ARS)", () => {
		expect(titles("ARS", 12)).toEqual([
			"Arq",
			"Banco Ciudad",
			"Banco de la Nación Argentina",
			"Banco Galicia",
			"Banco Hipotecario",
			"Banco Macro",
			"Banco Provincia",
			"Banco Supervielle",
			"Itaú",
			"Mercado Pago",
			"Santander",
			"Ualá",
		]);
		expect(logosForPicker("ARS")[12]?.countries).not.toContain("ar");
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
