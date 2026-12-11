import { describe, expect, it } from "vitest";
import { checkSvg } from "./svg-guard";
import { normalizeSvg } from "./svg-normalize";

const d = "M10.5 0.25C5 5 3 3 1 1z";

describe("normalizeSvg", () => {
	it("drops editor data and keeps the drawing and its path data as they are", () => {
		const out = normalizeSvg(
			`<?xml version="1.0"?><!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x.dtd"><!-- made in an editor --><svg xmlns="http://www.w3.org/2000/svg" xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" xmlns:sodipodi="x" viewBox="0 0 9 9"><metadata><rdf:RDF/></metadata><sodipodi:namedview inkscape:zoom="1"/><desc>d</desc><path inkscape:label="a" fill="#012345" d="${d}"/></svg>`,
		);
		expect(out).toBe(
			`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9 9"><path fill="#012345" d="${d}"/></svg>\n`,
		);
		expect(checkSvg(out)).toEqual([]);
	});

	it("turns class rules into style attributes, the class rule before an inline style", () => {
		const out = normalizeSvg(
			`<svg viewBox="0 0 9 9"><style>.a,.b{fill:#111;stroke:none}.b{fill:#222} tspan{white-space:pre}</style><path class="a" d="${d}"/><path class="b" style="stroke:red" d="${d}"/><path class="zz" d="${d}"/></svg>`,
		);
		expect(out).toContain(`<path d="${d}" style="fill:#111;stroke:none"/>`);
		expect(out).toContain(
			`<path d="${d}" style="fill:#111;stroke:none;fill:#222;stroke:red"/>`,
		);
		expect(out).toContain(`<path d="${d}"/>`);
		expect(out).not.toContain("class");
		expect(checkSvg(out)).toEqual([]);
	});

	it("refuses a stylesheet it cannot turn into the same drawing", () => {
		for (const css of [
			".a path{fill:red}",
			"@import 'x';",
			"#x{fill:red}",
			".a:hover{fill:red}",
		])
			expect(() =>
				normalizeSvg(
					`<svg><style>${css}</style><path class="a" d="${d}"/></svg>`,
				),
			).toThrow();
	});

	it("passes a stylesheet escape on, for the guard to refuse", () => {
		const out = normalizeSvg(
			String.raw`<svg><style>.a{fill:\75rl(https://x)}</style><path class="a" d="${d}"/></svg>`,
		);
		expect(checkSvg(out)).toContain("<path> style has a backslash");
	});

	it("refuses an at-rule or a rule it cannot reproduce anywhere in the sheet", () => {
		for (const css of [
			"@media print{.a{fill:red}} .b{fill:blue}",
			".b{fill:blue} @media print{.a{fill:red}}",
			"@supports (a:b){.a{fill:red}} .b{fill:blue}",
			"@font-face{font-family:x} .b{fill:blue}",
			".b{fill:blue} @import 'x';",
			".b{fill:blue} .a:hover{fill:red} .c{fill:blue}",
			".b{fill:blue} stray .c{fill:blue}",
		])
			expect(
				() =>
					normalizeSvg(
						`<svg><style>${css}</style><path class="b" d="${d}"/></svg>`,
					),
				css,
			).toThrow();
	});

	it("leaves an element the guard refuses for the guard to refuse", () => {
		const out = normalizeSvg(`<svg><text>hi</text></svg>`);
		expect(checkSvg(out)).toContain("<text> is not an allowed element");
	});
});
