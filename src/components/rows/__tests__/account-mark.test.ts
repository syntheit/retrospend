import { createElement as h } from "react";
import { describe, expect, it } from "vitest";
import { AccountMark } from "~/components/rows/account-mark";
import { render } from "~/components/ui/__tests__/render";

const mark = (value: string) =>
	render(
		h(AccountMark, { icon: { kind: "BRAND", value }, name: "x", size: "row" }),
	);

describe("AccountMark with a full-color logo", () => {
	it("draws a logo that shows in both themes as the file alone", () => {
		const html = mark("bancogalicia");
		expect(html).toContain("/images/account-logos/bancogalicia.svg");
		expect(html).not.toContain("mask-image");
	});

	it("swaps in the text-color silhouette in the dark theme only when the ink vanishes there", () => {
		const html = mark("ally"); // darkInk
		const img = /<img[^>]*class="([^"]*)"/.exec(html)?.[1] ?? "";
		const sil = /<span class="([^"]*bg-current[^"]*)"/.exec(html)?.[1] ?? "";
		expect(img).toContain("dark:hidden");
		expect(sil).toContain("hidden dark:block");
		expect(html).toContain("mask-image:url(/images/account-logos/ally.svg)");
		expect(html).toContain("mask-size:contain");
	});

	it("swaps in the silhouette in the light theme only when the ink vanishes there", () => {
		const html = mark("commonwealthbank"); // lightInk
		const img = /<img[^>]*class="([^"]*)"/.exec(html)?.[1] ?? "";
		const sil = /<span class="([^"]*bg-current[^"]*)"/.exec(html)?.[1] ?? "";
		expect(img).toContain("hidden dark:block");
		expect(sil).toContain("dark:hidden");
		expect(sil).not.toContain("hidden dark:block");
	});
});
