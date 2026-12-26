import {
	currencyMoved,
	type EditFields,
	isEntered,
	type Rebased,
	rebaseEdit,
	savesDifferently,
} from "@retrospend/domain/edit-rebase";
import { settleSave } from "@retrospend/domain/save-outcome";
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

const splitOf = (d: ExpenseDraft) => [
	d.paidByKey,
	d.splitMode,
	d.splitMode === "EQUAL"
		? []
		: Object.entries(d.parts).sort(([a], [b]) => (a < b ? -1 : 1)),
	people(d),
];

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
		entered: splitOf,
		// A set amount is in the expense's currency.
		saved: (d) => [...splitOf(d), d.splitMode === "EXACT" ? d.currency : null],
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

interface Drafts {
	/** The expense as the composer read it. */
	opened: ExpenseDraft;
	/** What the person made of it. */
	mine: ExpenseDraft;
	/** As it is saved now. */
	now: ExpenseDraft;
	locale: string;
}

const mergeOf = ({ locale, ...drafts }: Drafts) => {
	const fields = fieldsIn(locale);
	const { opened, mine, now } = drafts;
	// Set amounts add up to the total, in its currency: with a split of the
	// person's own they stay together. One they left alone follows the expense.
	const isSetAmounts =
		mine.splitMode === "EXACT" && isEntered(fields.split, opened, mine);
	return {
		opened,
		mine,
		now,
		fields,
		together: currencyMoved(drafts)
			? [["amount", "rate", ...(isSetAmounts ? (["split"] as const) : [])]]
			: [],
	} satisfies Parameters<typeof rebaseEdit<ExpenseDraft, DraftField>>[0];
};

export const rebaseDraft = (
	drafts: Drafts,
): Rebased<ExpenseDraft, DraftField> => rebaseEdit(mergeOf(drafts));

/** After a save nobody can tell of: `now` is its own doing, or the new base of the edit. */
export function settleDraft(
	drafts: Drafts,
): "saved" | Rebased<ExpenseDraft, DraftField> {
	const end = settleSave({ ...mergeOf(drafts), isSameRow: false });
	return end.kind === "moved" ? end : "saved";
}
