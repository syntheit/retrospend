import { describe, expect, it } from "vitest";
import {
	currencyMoved,
	type EditFields,
	isStored,
	rebaseEdit,
	savesDifferently,
} from "./edit-rebase";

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
) =>
	rebaseEdit({
		fields: FIELDS,
		opened,
		mine: { ...opened, ...mine },
		now: { ...opened, ...now },
		together,
	});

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

	it("is the newer row itself when nothing was changed", () => {
		const now = { ...opened, title: "Dinner" };
		expect(
			rebaseEdit({ fields: FIELDS, opened, mine: { ...opened }, now }).draft,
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

describe("a save nobody answered", () => {
	const sent = { ...opened, title: "Newsstand" };
	const holds = (now: Partial<Draft>, from = opened) =>
		isStored({
			fields: FIELDS,
			opened: from,
			sent: { ...sent, rate: from.rate },
			now: { ...sent, ...now },
			mayFill: ["rate"],
		});

	it("went through when the row holds what it sent", () => {
		expect(holds({})).toBe(true);
		expect(holds({ title: "Kiosk" })).toBe(false);
		expect(holds({ amount: "20" })).toBe(false);
	});

	it("may have been filled in only where the person left it alone", () => {
		expect(holds({ rate: "mep" })).toBe(true);
		const picked = isStored({
			fields: FIELDS,
			opened,
			sent: { ...sent, rate: "mep" },
			now: { ...sent, rate: "official" },
			mayFill: ["rate"],
		});
		expect(picked).toBe(false);
	});
});

it("tells when a currency moved on either side", () => {
	const usd = { ...opened, currency: "USD" };
	expect(currencyMoved({ opened, mine: opened, now: opened })).toBe(false);
	expect(currencyMoved({ opened, mine: usd, now: opened })).toBe(true);
	expect(currencyMoved({ opened, mine: opened, now: usd })).toBe(true);
	expect(savesDifferently(FIELDS.money, opened, usd)).toBe(true);
});
