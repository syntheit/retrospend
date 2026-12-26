import { describe, expect, it } from "vitest";
import type { ExpenseDraft } from "./draft";
import { rebaseDraft, wentThrough } from "./rebase-draft";

const you = { participantType: "user" as const, participantId: "me" };
const person = (participantId: string) => ({
	participantType: "user" as const,
	participantId,
	name: participantId,
});
const opened: ExpenseDraft = {
	editing: { source: "shared", id: "e1", updatedAt: "2026-11-10T12:00:00Z" },
	newId: "n",
	currency: "ARS",
	amountText: "10",
	minor: 1000,
	title: "Asado",
	categoryId: "food",
	categoryTouched: true,
	date: "2026-11-09",
	rateType: null,
	custom: false,
	customText: "",
	customRate: null,
	savedRate: null,
	projectId: null,
	youIncluded: true,
	others: [person("ana")],
	paidBy: you,
	outsidePayer: null,
	split: "even",
	by: "amount",
	exact: {},
	pct: {},
	shares: {},
	spread: "one",
	exclude: false,
	excludeTouched: true,
	excludeAuto: false,
	note: "",
	location: "",
};
const LATER = {
	editing: { ...opened.editing, updatedAt: "2026-11-10T12:05:00Z" },
} as Pick<ExpenseDraft, "editing">;
const rebase = (
	mine: Partial<ExpenseDraft>,
	theirs: Partial<ExpenseDraft>,
	from: Partial<ExpenseDraft> = {},
) =>
	rebaseDraft({
		opened: { ...opened, ...from },
		mine: { ...opened, ...from, ...mine },
		now: { ...opened, ...from, ...LATER, ...theirs },
	});
const sorted = (fields: readonly string[]) => [...fields].sort();

describe("the web's edit of an expense that changed", () => {
	it("a title of the person's goes on the newer row, whose stamp the next save names", () => {
		const { draft, both } = rebase(
			{ title: "Asado at home" },
			{ minor: 2000, amountText: "20" },
		);
		expect(draft).toMatchObject({
			title: "Asado at home",
			minor: 2000,
			amountText: "20",
			...LATER,
		});
		expect(both).toEqual([]);
	});

	it("set amounts typed in pesos never become dollars", () => {
		const parts = { "user:me": 200, "user:ana": 800 };
		const byAmount = { split: "custom", by: "amount" } as const;
		const { draft, both } = rebase(
			{ exact: parts },
			// Somebody corrected the currency: the 5 and 5 are dollars now.
			{ currency: "USD" },
			{ ...byAmount, exact: { "user:me": 500, "user:ana": 500 } },
		);
		expect(draft).toMatchObject({ currency: "ARS", minor: 1000, exact: parts });
		expect(sorted(both)).toEqual(["amount", "split"]);
	});

	it("percents follow a new currency", () => {
		const byPct = { split: "custom", by: "pct" } as const;
		const { draft } = rebase(
			{ pct: { "user:me": 20, "user:ana": 80 } },
			{ currency: "USD", minor: 700, amountText: "7" },
			{ ...byPct, pct: { "user:me": 50, "user:ana": 50 } },
		);
		expect(draft).toMatchObject({
			currency: "USD",
			minor: 700,
			pct: { "user:me": 20, "user:ana": 80 },
		});
	});

	it("the people of a split stay with the project they were picked in", () => {
		const { draft, both } = rebase(
			{ others: [person("bruno")] },
			{ projectId: "trip", others: [person("carla")] },
		);
		expect(draft).toMatchObject({
			projectId: null,
			others: [person("bruno")],
		});
		expect(sorted(both)).toEqual(["project", "split"]);
	});

	it("a custom rate is its number, whichever way it was picked", () => {
		const saved = { rateType: "custom", customRate: "1400", savedRate: "1400" };
		// Custom opened and left as it was: no change of the person's.
		expect(
			rebase(
				{ custom: true, customText: "1,400" },
				{ customRate: "1500", savedRate: "1500" },
				saved,
			).draft,
		).toMatchObject({ customRate: "1500" });
	});
});

describe("a save of the web that nobody answered", () => {
	const sent = { ...opened, title: "Asado at home" };
	it("went through when the expense is as it was sent, with a rate type the save filled in", () => {
		const now = { ...sent, ...LATER, rateType: "blue" };
		expect(wentThrough({ opened, sent, now })).toBe(true);
	});
	it("did not when somebody else's change is there", () => {
		const now = { ...opened, ...LATER, minor: 2000 };
		expect(wentThrough({ opened, sent, now })).toBe(false);
	});
});
