import { rebaseEdit } from "@retrospend/domain/edit-rebase";
import { savedState } from "@retrospend/domain/save-outcome";
import { type ExpenseDraft, expenseFromEntry, sharedFromDetail } from "./draft";
import { differs, expenseMerge } from "./rebaseDraft";

const LOCALE = "en-US";
const entry = (over: object = {}) =>
	expenseFromEntry(
		{
			id: "e1",
			title: "Lunch",
			amount: { minor: 1000, currency: "ARS" },
			rateType: "blue",
			date: "2026-11-09",
			categoryId: "cafe",
			location: "Tortoni",
			description: "with Ana",
			amortizeOver: null,
			excludeFromAnalytics: false,
			updatedAt: "2026-11-10T12:00:00.000Z",
			...over,
		},
		LOCALE,
	);
type Forms = Record<"opened" | "mine" | "now", ExpenseDraft>;
const rebaseDraft = (forms: Forms) =>
	rebaseEdit(expenseMerge(LOCALE), forms, []);
/** After a save nobody can tell of, on a row whose stamp moved. */
const settleDraft = (forms: Forms) => ({
	kind: savedState(expenseMerge(LOCALE), forms, [], false),
	...rebaseDraft(forms),
});
const LATER = "2026-11-10T12:05:00.000Z";
const rebased = (mine: Partial<ExpenseDraft>, theirs: object) => {
	const opened = entry();
	return rebaseDraft({
		opened,
		mine: { ...opened, ...mine },
		now: entry({ updatedAt: LATER, ...theirs }),
	});
};

it("each field that was not touched is the newer one's, each that was is the person's", () => {
	const { draft, both } = rebased(
		{ note: "with Bruno", date: "2026-11-08" },
		{
			title: "Dinner",
			amount: { minor: 2000, currency: "ARS" },
			rateType: "mep",
			categoryId: "groceries",
			location: null,
			amortizeOver: 3,
			excludeFromAnalytics: true,
		},
	);
	expect(draft).toMatchObject({
		note: "with Bruno",
		date: "2026-11-08",
		title: "Dinner",
		amountText: "20",
		rateType: "mep",
		categoryId: "groceries",
		location: "",
		spread: 3,
		exclude: true,
	});
	expect(draft.editing?.updatedAt).toBe(LATER);
	expect(both).toEqual([]);
});

it("an edit with nothing typed becomes the newer expense itself", () => {
	const now = entry({ updatedAt: LATER, title: "Dinner" });
	const opened = entry();
	const { draft } = rebaseDraft({ opened, mine: opened, now });
	expect(draft).toBe(now);
});

it("the same change on both sides is no clash", () => {
	const theirs = { amount: { minor: 2000, currency: "ARS" } };
	expect(rebased({ amountText: "20.00" }, theirs).both).toEqual([]);
	expect(rebased({ amountText: "30" }, theirs).both).toEqual(["amount"]);
});

it("an amount typed in one currency never lands in another", () => {
	const inDollars = { amount: { minor: 700, currency: "USD" }, rateType: null };
	const { draft, both } = rebased({ amountText: "30" }, inDollars);
	expect(draft).toMatchObject({
		amountText: "30",
		currency: "ARS",
		rateType: "blue",
	});
	expect(both).toEqual(["amount", "rate"]);
	// Nothing of the money was touched here: all of it follows.
	expect(rebased({ title: "Dinner" }, inDollars).draft).toMatchObject({
		title: "Dinner",
		amountText: "7",
		currency: "USD",
		rateType: null,
	});
});

describe("a saved rate is known", () => {
	const opened = entry({ rateType: null });
	it("a custom one by its number, whichever way it was typed", () => {
		const mine: ExpenseDraft = {
			...opened,
			custom: true,
			customEdited: true,
			customText: "1,400",
		};
		const at = (rate: string) =>
			settleDraft({
				opened,
				mine,
				now: entry({ updatedAt: LATER, rateType: "custom", rate }),
			});
		expect(at("1400").kind).toBe("saved");
		expect(at("1500")).toMatchObject({ kind: "moved", both: ["rate"] });
	});

	it("one left to the server after a new currency is whatever it booked", () => {
		const mine = { ...opened, currency: "USD", amountText: "7" };
		const now = entry({
			updatedAt: LATER,
			amount: { minor: 700, currency: "USD" },
			rateType: "blue",
		});
		expect(settleDraft({ opened, mine, now }).kind).toBe("saved");
	});
});

describe("a split", () => {
	const person = (id: string) => ({ type: "user" as const, id });
	const detail = (minor: number, ids: string[], shares: number[]) =>
		sharedFromDetail(
			{
				id: "s1",
				title: "Dinner",
				amount: { minor, currency: "ARS" },
				date: "2026-11-09",
				notes: null,
				splitMode: "EXACT",
				project: null,
				category: { id: "cafe", name: "Cafe" },
				paidBy: person("me1"),
				splits: ids.map((id, i) => ({
					...person(id),
					share: { minor: shares[i] ?? 0, currency: "ARS" },
					percentage: null,
					units: null,
				})),
				updatedAt: LATER,
			},
			LOCALE,
			"me1",
		);
	const opened = detail(1000, ["me1", "lucia1"], [500, 500]);
	const mine = {
		...opened,
		parts: { "user:me1": "2", "user:lucia1": "8" },
		splitTouched: true,
	};

	it("the person's parts stay over the same people, and are named as a clash", () => {
		const now = detail(2000, ["me1", "lucia1"], [1000, 1000]);
		const out = rebaseDraft({ opened, mine, now });
		expect(out.draft).toMatchObject({
			amountText: "20",
			parts: mine.parts,
			splitTouched: true,
		});
		expect(out).toMatchObject({ both: ["split"], dropped: [] });
	});

	it("amounts typed in one currency stay in it, with the total they add up to", () => {
		const now = {
			...detail(1000, ["me1", "lucia1"], [500, 500]),
			currency: "USD",
		};
		const { draft, both } = rebaseDraft({ opened, mine, now });
		expect(draft).toMatchObject({
			amountText: "10",
			currency: "ARS",
			parts: mine.parts,
		});
		// "5" is 5 pesos there and 5 dollars here: Save would replace both.
		expect(both.toSorted()).toEqual(["amount", "split"]);
	});

	it("set amounts nobody touched follow the expense, also when the currency was changed here", () => {
		const now = detail(1000, ["me1", "lucia1"], [300, 700]);
		const { draft, both } = rebaseDraft({
			opened,
			mine: { ...opened, currency: "USD", amountText: "7" },
			now,
		});
		expect(draft).toMatchObject({
			currency: "USD",
			amountText: "7",
			parts: now.parts,
		});
		expect(both).toEqual([]);
	});

	it("a saved one is known: parts the server scaled, and parts written another way", () => {
		// Only the amount was changed, 10 to 30: the server scales 5 and 5 to 15 and 15.
		const scaled = settleDraft({
			opened,
			mine: { ...opened, amountText: "30" },
			now: detail(3000, ["me1", "lucia1"], [1500, 1500]),
		});
		expect(scaled.kind).toBe("saved");
		const typed = settleDraft({
			opened,
			mine: { ...mine, parts: { "user:me1": "2.0", "user:lucia1": "8.00" } },
			now: detail(1000, ["me1", "lucia1"], [200, 800]),
		});
		expect(typed.kind).toBe("saved");
	});

	it("percents mean the same in any currency, and follow it", () => {
		const by = (minor: number, currency: string) => ({
			...opened,
			amountText: String(minor / 100),
			currency,
			splitMode: "PERCENTAGE" as const,
			parts: { "user:me1": "50", "user:lucia1": "50" },
		});
		const { draft, both } = rebaseDraft({
			opened: by(1000, "ARS"),
			mine: {
				...by(1000, "ARS"),
				parts: { "user:me1": "20", "user:lucia1": "80" },
				splitTouched: true,
			},
			now: by(700, "USD"),
		});
		expect(draft).toMatchObject({
			currency: "USD",
			amountText: "7",
			parts: { "user:me1": "20", "user:lucia1": "80" },
		});
		expect(both).toEqual([]);
	});

	it("parts for people who are not the ones on it any more are not kept, and that is said", () => {
		const now = detail(1000, ["me1", "ana1"], [500, 500]);
		const out = rebaseDraft({ opened, mine, now });
		expect(out.draft).toBe(now);
		expect(out.dropped).toEqual(["split"]);
	});

	it("differs by what is saved, not by how it was typed", () => {
		expect(differs("split", opened, { ...opened }, LOCALE)).toBe(false);
		expect(differs("split", opened, mine, LOCALE)).toBe(true);
	});
});
