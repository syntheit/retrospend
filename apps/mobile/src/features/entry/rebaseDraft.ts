import {
	currencyMoved,
	type EditFields,
	type Rebased,
	rebaseEdit,
	savesDifferently,
} from "@retrospend/domain/edit-rebase";
import { amountMinor, type RateChoice, rateFields } from "./draftAmount";
import type { ExpenseDraft } from "./draftExpense";

// An edit whose expense changed since the composer opened: which of its fields
// are one thing to a person, for the domain's merge.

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

const people = (d: ExpenseDraft) => [...d.withKeys].sort().join();

const fieldsIn = (locale: string): EditFields<ExpenseDraft, DraftField> => ({
	amount: {
		names: ["amountText", "currency"],
		saved: (d) => [
			amountMinor(d.amountText, locale, d.currency) ?? d.amountText,
			d.currency,
		],
	},
	rate: { names: RATE, saved: (d) => [rateFields(d, locale), d.savedRate] },
	title: { names: ["title"], saved: (d) => d.title.trim() },
	category: { names: ["categoryId"], saved: (d) => d.categoryId },
	date: { names: ["date"], saved: (d) => d.date },
	note: { names: ["note"], saved: (d) => d.note.trim() },
	location: { names: ["location"], saved: (d) => d.location.trim() },
	spread: { names: ["spread"], saved: (d) => d.spread },
	exclude: {
		names: ["exclude", "excludeTouched", "excludeAuto"],
		saved: (d) => d.exclude,
	},
	split: {
		names: ["paidByKey", "splitMode", "parts", "splitTouched"],
		saved: (d) => [
			d.paidByKey,
			d.splitMode,
			// A set amount is in the expense's currency.
			d.splitMode === "EXACT" ? d.currency : null,
			d.splitMode === "EQUAL"
				? []
				: Object.entries(d.parts).sort(([a], [b]) => (a < b ? -1 : 1)),
			people(d),
		],
		// The phone can't change who is on it: parts for other people say nothing.
		fits: (mine, now) => people(mine) === people(now),
	},
});

/** Whether two drafts of one expense would save a field differently. */
export const differs = (
	field: DraftField,
	a: ExpenseDraft,
	b: ExpenseDraft,
	locale: string,
): boolean => savesDifferently(fieldsIn(locale)[field], a, b);

/** `opened`: the expense as the composer read it. `mine`: what the person made of it. `now`: as it is saved now. */
export function rebaseDraft(input: {
	opened: ExpenseDraft;
	mine: ExpenseDraft;
	now: ExpenseDraft;
	locale: string;
}): Rebased<ExpenseDraft, DraftField> {
	const { locale, ...drafts } = input;
	const { mine } = drafts;
	const hasAmounts = mine.splitTouched && mine.splitMode === "EXACT";
	return rebaseEdit({
		...drafts,
		fields: fieldsIn(locale),
		together: currencyMoved(drafts)
			? [["amount", "rate", ...(hasAmounts ? (["split"] as const) : [])]]
			: [],
	});
}
