import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "~/test/uiRules/paths";
import {
	ALLOWED_ELEMENTS,
	checkSvg,
	MAX_SVG_BYTES,
	REFUSED_ELEMENTS,
} from "./svg-guard";

/** The folders and the file kinds each may hold: the logos are also PNGs (png-guard.test.ts). */
const FOLDERS: [folder: string, extensions: string][] = [
	["public/images/account-logos", "svg|png"],
	["public/images/flags", "svg"],
];

const svg = (inner: string, attrs = "") =>
	`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"${attrs}>${inner}</svg>`;

describe("the files served from public/images", () => {
	for (const [folder, extensions] of FOLDERS) {
		const dir = join(REPO_ROOT, folder);

		it(`hold only regular lower case ${extensions.replace("|", " or ")} files, no folders: ${folder}`, () => {
			const entries = readdirSync(dir, { withFileTypes: true });
			expect(entries.length).toBeGreaterThan(50);
			const odd = entries
				.filter(
					(e) =>
						!e.isFile() ||
						!new RegExp(`^[a-z0-9_-]+\\.(${extensions})$`).test(e.name),
				)
				.map((e) => e.name);
			expect(odd).toEqual([]);
		});

		it(`pass the SVG guard: ${folder}`, () => {
			const refused = readdirSync(dir)
				.filter((f) => f.endsWith(".svg"))
				.flatMap((f) =>
					checkSvg(readFileSync(join(dir, f), "utf8")).map(
						(why) => `${f}: ${why}`,
					),
				);
			expect(refused).toEqual([]);
		});
	}
});

describe("checkSvg", () => {
	it("accepts a plain drawing with gradients, clips and an own-file reference", () => {
		const ok = svg(
			`<title>x</title><defs><linearGradient id="g"><stop offset="0" stop-color="#fff"/></linearGradient><clipPath id="c"><rect width="5" height="5"/></clipPath></defs><g clip-path="url(#c)"><path fill="url(#g)" d="M0 0h5v5z"/><use href="#c"/><use xlink:href="#c"/></g>`,
		);
		expect(checkSvg(svg(`<path d="M0 0h5v5z"/>`))).toEqual([]);
		expect(
			checkSvg(
				ok.replace("<svg ", '<svg xmlns:xlink="http://www.w3.org/1999/xlink" '),
			),
		).toEqual([]);
	});

	it("allows exactly the listed elements", () => {
		for (const name of ALLOWED_ELEMENTS) {
			if (name === "svg") continue;
			expect(checkSvg(svg(`<${name}/>`)), name).toEqual([]);
		}
	});

	it("refuses each named element that can run, fetch or restyle", () => {
		expect(REFUSED_ELEMENTS).toEqual([
			"a",
			"animate",
			"animateTransform",
			"set",
			"foreignObject",
			"image",
			"style",
			"script",
			"iframe",
		]);
		for (const name of REFUSED_ELEMENTS)
			expect(checkSvg(svg(`<${name}/>`)), name).not.toEqual([]);
	});

	it("refuses a <set> that rewrites an href", () => {
		const why = checkSvg(
			svg(
				`<a href="#x"><set attributeName="href" to="javascript:alert(1)"/><path d="M0 0"/></a>`,
			),
		);
		expect(why).toContain("<set> is not an allowed element");
	});

	it("refuses a <set> even on an element that is allowed", () => {
		expect(
			checkSvg(
				svg(`<path d="M0 0"><set attributeName="href" to="#a"/></path>`),
			),
		).toContain("<set> is not an allowed element");
	});

	it("refuses an xlink:href that is not a #id, whatever the scheme", () => {
		for (const href of [
			"javascript:alert(1)",
			"JaVa\tScRiPt:alert(1)",
			"data:image/svg+xml;base64,AAAA",
			"https://example.com/x.svg",
			"other.svg#a",
			"",
		]) {
			const why = checkSvg(svg(`<use xlink:href="${href}"/>`));
			expect(why, href).toContain("<use> xlink:href is not a #id reference");
		}
		expect(checkSvg(svg(`<use href="//evil.example/a.svg#a"/>`))).not.toEqual(
			[],
		);
	});

	it("refuses a style element and a stylesheet import", () => {
		expect(checkSvg(svg(`<style>.a{fill:red}</style>`))).toContain(
			"<style> is not an allowed element",
		);
		expect(checkSvg(svg(`<path d="M0 0" style="@import 'x'"/>`))).not.toEqual(
			[],
		);
	});

	it("refuses an event handler on any element, in any case", () => {
		expect(checkSvg(svg(`<path d="M0 0"/>`, ` onload="alert(1)"`))).toContain(
			"<svg> has the event handler onload",
		);
		expect(checkSvg(svg(`<path d="M0 0" OnClick="x()"/>`))).toContain(
			"<path> has the event handler OnClick",
		);
	});

	it("refuses a url( that is not url(#id), in an attribute or a style", () => {
		for (const value of [
			"url(https://example.com/a.svg#x)",
			"url(a.svg#x)",
			"url('#x')",
			"url( #x)",
			"url(data:image/png;base64,AAAA)",
		])
			expect(
				checkSvg(svg(`<path d="M0 0" fill="${value}"/>`)),
				value,
			).not.toEqual([]);
		expect(
			checkSvg(svg(`<path d="M0 0" style="fill:url(https://e.example/a)"/>`)),
		).not.toEqual([]);
		expect(checkSvg(svg(`<path d="M0 0" style="fill:url(#x)"/>`))).toEqual([]);
	});

	it("refuses a CSS escape or fetching function that spells a url( another way", () => {
		for (const style of [
			String.raw`fill:\75rl(https://x)`,
			String.raw`fill:u\72l(/api/x)`,
			"background:image-set('/api/x' 1x)",
			"background:-webkit-image-set('/api/x' 1x)",
			"background:IMAGE-SET('/api/x' 1x)",
			"background:image('/api/x')",
			"background:cross-fade(url(#a), url(#b), 50%)",
			"background:element(#a)",
			"background:src('/api/x')",
			"fill:URL(https://x)",
			"fill:Url( /api/x )",
		])
			expect(
				checkSvg(svg(`<path d="M0 0" style="${style}"/>`)),
				style,
			).not.toEqual([]);
		// Each is refused for its own reason, not only because another check saw it.
		expect(checkSvg(svg(`<path d="M0 0" fill="a\\b"/>`))).toContain(
			"<path> fill has a backslash",
		);
		expect(
			checkSvg(svg(`<path d="M0 0" style="background:image-set('a' 1x)"/>`)),
		).toContain("<path> style has a CSS function that fetches");
	});

	it("refuses javascript: and data: wherever they hide in a value", () => {
		for (const value of [
			"javascript:alert(1)",
			"java&#10;script:alert(1)",
			"java\u0001script:alert(1)",
			"data:text/html,x",
			"vbscript:x",
		])
			expect(
				checkSvg(svg(`<path d="M0 0" aria-label="${value}"/>`)),
				value,
			).not.toEqual([]);
	});

	it("refuses text inside drawing elements, a DOCTYPE, CDATA and other instructions", () => {
		expect(checkSvg(svg(`<g>hello</g>`))).not.toEqual([]);
		expect(
			checkSvg(`<!DOCTYPE svg [<!ENTITY a "x">]>${svg(`<path d="M0 0"/>`)}`),
		).not.toEqual([]);
		expect(checkSvg(svg(`<g><![CDATA[x]]></g>`))).not.toEqual([]);
		expect(
			checkSvg(`<?xml-stylesheet href="a.css"?>${svg(`<path d="M0 0"/>`)}`),
		).not.toEqual([]);
	});

	it("refuses a broken or doubled file, and anything over 60 KB", () => {
		expect(checkSvg(`<svg><path d="M0 0"></svg>`)).not.toEqual([]);
		expect(checkSvg(`<svg/><svg/>`)).not.toEqual([]);
		expect(checkSvg(`<path d="M0 0"/>`)).not.toEqual([]);
		expect(checkSvg(svg(`<path d="M0 0" d="M1 1"/>`))).not.toEqual([]);
		const big = svg(`<path d="${"M0 0".repeat(MAX_SVG_BYTES / 4)}"/>`);
		expect(checkSvg(big)[0]).toMatch(/is over/);
		expect(checkSvg(svg(`<path d="M0 0"/>`))).toEqual([]);
	});
});
