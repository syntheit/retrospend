import { describe, expect, it } from "vitest";
import { type EditFields, isOtherCurrency, rebaseEdit } from "./edit-rebase";

interface Draft {
	title: string;
	/** As typed. */
	amount: string;
	currency: string;
	rate: string | null;
	parts: string;
}
type Field = "title" | "money" | "rate" | "parts";
const FIELDS: EditFields<Draft, Field> = {
	title: { names: ["title"], saved: (d) => d.title.trim() },
	money: {
		names: ["amount", "currency"],
		saved: (d) => [Number(d.amount), d.currency],
	},
	rate: { names: ["rate"], saved: (d) => d.rate },
	parts: {
		names: ["parts"],
		saved: (d) => d.parts,
		fits: (_mine, now) => now.parts !== "none",
	},
};
const opened: Draft = {
	title: "Kiosk",
	amount: "10",
	currency: "ARS",
	rate: "blue",
	parts: "5 5",
};
const rebase = (
	mine: Partial<Draft>,
	now: Partial<Draft>,
	together: Field[][] = [],
	before: Field[] = [],
) =>
	rebaseEdit(
		{ fields: FIELDS, together: () => together },
		{ opened, mine: { ...opened, ...mine }, now: { ...opened, ...now } },
		before,
	);

describe("an edit on a newer row", () => {
	it("keeps what the person changed, and the rest is the newer row's", () => {
		expect(rebase({ title: "Newsstand" }, { amount: "20" })).toEqual({
			draft: { ...opened, title: "Newsstand", amount: "20" },
			kept: ["title"],
			both: [],
			dropped: [],
		});
	});

	it("names what both changed, and not what both changed alike or wrote another way", () => {
		expect(rebase({ amount: "30" }, { amount: "20" }).both).toEqual(["money"]);
		expect(rebase({ amount: "20.00" }, { amount: "20" }).both).toEqual([]);
		// Written another way is no change of the person's either.
		expect(rebase({ amount: "10.0" }, { amount: "20" }).kept).toEqual([]);
	});

	it("a value typed back after it was sent stays, and is named; one the row left alone is not", () => {
		// 10 was opened, 30 sent, 10 typed again: the 30 lands and refuses the next save.
		expect(rebase({}, { amount: "30" }, [], ["money"])).toMatchObject({
			draft: { amount: "10" },
			both: ["money"],
		});
		expect(
			rebase({ amount: "30" }, { title: "Bar" }, [], ["money"]),
		).toMatchObject({ draft: { title: "Bar", amount: "30" }, both: [] });
	});

	it("is the newer row itself when nothing was changed", () => {
		const now = { ...opened, title: "Dinner" };
		expect(
			rebaseEdit({ fields: FIELDS }, { opened, mine: { ...opened }, now }, [])
				.draft,
		).toBe(now);
	});

	it("keeps or follows a group as one, also through another group", () => {
		const theirs = { amount: "7", currency: "USD", rate: null, parts: "4 3" };
		const { draft, both } = rebase({ parts: "2 8" }, theirs, [
			["money", "rate"],
			["money", "parts"],
		]);
		expect(draft).toEqual({ ...opened, parts: "2 8" });
		expect([...both].sort()).toEqual(["money", "parts", "rate"]);
		// Nothing of a group was changed here: all of it follows.
		expect(
			rebase({ title: "x" }, theirs, [["money", "rate"]]).draft,
		).toMatchObject(theirs);
	});

	it("drops what does not fit the newer row, and says so beside the rest", () => {
		const out = rebase(
			{ parts: "2 8", amount: "30" },
			{ parts: "none", amount: "20" },
			[["money", "parts"]],
		);
		expect(out.draft).toMatchObject({ parts: "none", amount: "30" });
		expect(out).toMatchObject({ both: ["money"], dropped: ["parts"] });
	});
});

it("a rate left to the server follows the row and is never named; in another currency it stays open", () => {
	const fields = {
		...FIELDS,
		rate: { ...FIELDS.rate, isOpen: (d: Draft) => d.rate === null },
	};
	const together = (forms: { mine: Draft; now: Draft }) =>
		isOtherCurrency(forms) ? ([["money", "rate"]] as const) : [];
	// A new one in dollars at a peso home, found: the server booked it at blue.
	const blank = { ...opened, title: "", amount: "", rate: null };
	const mine = { ...blank, amount: "50", currency: "USD" };
	const take = (from: Draft, now: Partial<Draft>) =>
		rebaseEdit(
			{ fields, together },
			{ opened: from, mine, now: { ...blank, currency: "USD", ...now } },
			[],
		);
	const found = { amount: "5", rate: "blue" };
	expect(take(blank, found)).toMatchObject({
		draft: { amount: "50", rate: "blue" },
		both: ["money"],
	});
	expect(take({ ...blank, rate: "mep" }, found)).toMatchObject({
		draft: { rate: "blue" },
		both: ["money"],
	});
	expect(take(blank, { ...found, currency: "ARS" })).toMatchObject({
		draft: { amount: "50", currency: "USD", rate: null },
		both: ["money"],
	});
});
