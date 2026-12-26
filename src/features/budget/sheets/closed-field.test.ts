import { createElement as h } from "react";
import { describe, expect, it } from "vitest";
import { render } from "~/components/ui/__tests__/render";
import { PlaceSelect } from "~/features/entry/place-select";
import { EnvelopeSelect } from "./envelope-select";
import { SpentLine } from "./spent-line";

// The kit trigger truncates its value, which drops the row the items draw, so
// a select whose items have several parts lays the row out on its trigger.
const ROW = ["flex", "flex-1", "items-center", "gap-2", "text-left"].map(
	(c) => `*:data-[slot=select-value]:${c}`,
);
const usd = (minor: number) => ({ minor, currency: "USD" });
// The formatter joins a code and its number with a no-break space.
const words = (html: string) =>
	html.replace(/<[^>]+>/g, "").replace(/\s/g, " ");

describe("the closed field of a select with a mark, a name and an amount", () => {
	it("lays the envelope out in one row and leaves its note to the list", () => {
		const html = render(
			h(EnvelopeSelect, {
				label: "From",
				value: null,
				onChange: () => {},
				places: [],
			}),
		);
		for (const c of ROW) expect(html).toContain(c);
		expect(html).toContain("**:data-[slot=place-note]:hidden");
	});

	it("lays the account out in one row", () => {
		const html = render(
			h(PlaceSelect, {
				label: "Account",
				value: null,
				onChange: () => {},
				places: [],
			}),
		);
		for (const c of ROW) expect(html).toContain(c);
	});
});

describe("what a limit sheet says was spent", () => {
	it("names the limit when there is one", () => {
		const html = render(
			h(SpentLine, { name: "Groceries", spent: usd(-1200), limit: usd(5000) }),
		);
		expect(words(html)).toBe(
			"Groceries has USD 12.00 spent of a USD 50.00 limit.",
		);
	});

	it("says only what was spent without one", () => {
		const html = render(
			h(SpentLine, { name: "Groceries", spent: usd(-1200), limit: null }),
		);
		expect(words(html)).toBe("Groceries has USD 12.00 spent.");
	});
});
