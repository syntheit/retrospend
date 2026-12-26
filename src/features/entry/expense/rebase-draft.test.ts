import { rebaseEdit } from "@retrospend/domain/edit-rebase";
import { savedState } from "@retrospend/domain/save-outcome";
import { describe, expect, it } from "vitest";
import type { ExpenseDraft } from "./draft";
import { type DraftField, EXPENSE } from "./rebase-draft";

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
	rebaseEdit(
		EXPENSE,
		{
			opened: { ...opened, ...from },
			mine: { ...opened, ...from, ...mine },
			now: { ...opened, ...from, ...LATER, ...theirs },
		},
		[],
	);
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

describe("the expense read after a save nobody can tell of", () => {
	const settle = (
		mine: Partial<ExpenseDraft>,
		theirs: Partial<ExpenseDraft>,
		from: Partial<ExpenseDraft> = {},
		changed: readonly DraftField[] = [],
	) => {
		const forms = {
			opened: { ...opened, ...from },
			mine: { ...opened, ...from, ...mine },
			now: { ...opened, ...from, ...LATER, ...theirs },
		};
		return {
			kind: savedState(EXPENSE, forms, changed, false),
			...rebaseEdit(EXPENSE, forms, changed),
		};
	};

	it("a title over a custom rate of 1400 is saved, and so is a 1400 typed here", () => {
		const custom = {
			currency: "USD",
			rateType: "custom",
			customRate: "1400",
			savedRate: "1400",
		};
		const title = { title: "Asado at home" };
		expect(settle(title, title, custom).kind).toBe("saved");
		const typed = { custom: true, customText: "1,400", customRate: "1400" };
		expect(settle(typed, custom, { currency: "USD" }).kind).toBe("saved");
	});

	it("30 went out and 40 was typed since: the 40 is open over the 30", () => {
		const now = { minor: 3000, amountText: "30" };
		expect(settle({ minor: 4000, amountText: "40" }, now)).toMatchObject({
			kind: "moved",
			draft: { minor: 4000, ...LATER },
			both: ["amount"],
		});
	});

	it("the opened amount typed again stays, and a note another device wrote comes in unnamed", () => {
		const row = { minor: 3000, amountText: "30", note: "from Ana" };
		expect(settle({}, row, {}, ["amount"])).toMatchObject({
			draft: { minor: 1000, amountText: "10", note: "from Ana" },
			both: ["amount"],
		});
	});

	it("of two saves nobody can tell of, the row says which one is there", () => {
		const first = { minor: 3000, amountText: "30" };
		const both = { ...first, title: "Asado at home" };
		expect(settle(both, both).kind).toBe("saved");
		expect(settle(both, first)).toMatchObject({
			kind: "moved",
			draft: both,
			both: [],
		});
	});

	it("a new split saved is known, though it keeps no location and no exclusion", () => {
		const blank = { editing: null, title: "", minor: null, others: [] };
		const typed = { title: "Asado", minor: 1000, others: [person("ana")] };
		const extra = { location: "Tortoni", exclude: true, spread: "3" } as const;
		expect(settle({ ...typed, ...extra }, typed, blank).kind).toBe("saved");
	});

	it("a person taken off a new split after it was sent stays off, and that is named", () => {
		const blank = { editing: null, title: "", minor: null, others: [] };
		const typed = { title: "Asado", minor: 1000 };
		const sent = { ...typed, others: [person("ana"), person("bruno")] };
		expect(
			settle({ ...typed, others: [person("ana")] }, sent, blank),
		).toMatchObject({ draft: { others: [person("ana")] }, both: ["split"] });
	});

	it("a new one saved for yourself takes no people typed since, and says so", () => {
		const blank = { editing: null, title: "", minor: null, others: [] };
		const typed = { title: "Asado", minor: 1000 };
		const out = settle(
			{ ...typed, others: [person("ana")] },
			{
				...typed,
				editing: { source: "personal", id: "n", updatedAt: "later" },
			},
			blank,
		);
		expect(out).toMatchObject({
			kind: "moved",
			draft: { others: [] },
			dropped: ["split"],
		});
	});
});
