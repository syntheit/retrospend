import { amountMinor, type RateChoice, rateFields } from "./draftAmount";
import type { ExpenseDraft } from "./draftExpense";

// An edit whose expense changed since the composer opened. The new row is the
// base, and only what the person changed is laid over it, as Try again does for
// a parked edit (rebase.ts). What they did not touch follows the new row.

/** What of an expense a person changes as one thing. */
export type DraftField =
	| "amount"
	| "rate"
	| "title"
	| "category"
	| "date"
	| "note"
	| "location"
	| "spread"
	| "exclude"
	| "split";

const RATE = [
	"rateType",
	"custom",
	"customText",
	"customFlipped",
	"savedRate",
	"customEdited",
] as const satisfies readonly (keyof RateChoice)[];

/** The draft's own names of a field. */
const PARTS: Record<DraftField, readonly (keyof ExpenseDraft)[]> = {
	amount: ["amountText", "currency"],
	rate: RATE,
	title: ["title"],
	category: ["categoryId"],
	date: ["date"],
	note: ["note"],
	location: ["location"],
	spread: ["spread"],
	exclude: ["exclude", "excludeTouched", "excludeAuto"],
	split: ["paidByKey", "splitMode", "parts", "splitTouched"],
};
const FIELDS = Object.keys(PARTS) as DraftField[];

const people = (d: ExpenseDraft) => [...d.withKeys].sort().join();

/** A field as it is saved, so "20" and "20.00" are one amount. */
function savedAs(field: DraftField, d: ExpenseDraft, locale: string): unknown {
	switch (field) {
		case "amount":
			return [
				amountMinor(d.amountText, locale, d.currency) ?? d.amountText,
				d.currency,
			];
		case "rate":
			return [rateFields(d, locale), d.savedRate];
		case "title":
			return d.title.trim();
		case "category":
			return d.categoryId;
		case "note":
			return d.note.trim();
		case "location":
			return d.location.trim();
		case "split":
			return [
				d.paidByKey,
				d.splitMode,
				d.splitMode === "EQUAL"
					? []
					: Object.entries(d.parts).sort(([a], [b]) => (a < b ? -1 : 1)),
				people(d),
			];
		default:
			return d[field];
	}
}

/** Whether two drafts of one expense would save a field differently. */
export const differs = (
	field: DraftField,
	a: ExpenseDraft,
	b: ExpenseDraft,
	locale: string,
): boolean =>
	JSON.stringify(savedAs(field, a, locale)) !==
	JSON.stringify(savedAs(field, b, locale));

export interface Rebased {
	draft: ExpenseDraft;
	/** Changed here and there: the draft keeps the person's, which Save would put over the other. */
	both: DraftField[];
	/** The split is for other people now, so the person's change of it could not be kept. */
	splitDropped: boolean;
}

/** `opened`: the expense as the composer read it. `mine`: what the person made of it. `now`: as it is saved now. */
export function rebaseDraft(input: {
	opened: ExpenseDraft;
	mine: ExpenseDraft;
	now: ExpenseDraft;
	locale: string;
}): Rebased {
	const { opened, mine, now, locale } = input;
	const isMine = (f: DraftField) =>
		f === "split" ? mine.splitTouched : differs(f, opened, mine, locale);
	const isTheirs = (f: DraftField) => differs(f, opened, now, locale);
	const splitDropped = mine.splitTouched && people(mine) !== people(now);
	const kept = new Set(
		FIELDS.filter((f) => isMine(f) && !(f === "split" && splitDropped)),
	);
	// An amount and a rate mean nothing in another currency: once either side
	// changed that, the two are kept or followed as one.
	const isOneMoney =
		mine.currency !== opened.currency || now.currency !== opened.currency;
	if (isOneMoney && (kept.has("amount") || kept.has("rate")))
		kept.add("amount").add("rate");

	const draft = { ...now };
	for (const field of kept)
		for (const name of PARTS[field])
			Object.assign(draft, { [name]: mine[name] });
	const both = [...kept].filter(
		(f) => isTheirs(f) && differs(f, mine, now, locale),
	);
	return { draft: kept.size > 0 ? draft : now, both, splitDropped };
}
