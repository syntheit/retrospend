import {
	currencyMoved,
	type EditFields,
	isEntered,
	type Merge,
	savesDifferently,
} from "@retrospend/domain/edit-rebase";
import { amountMinor, customRateOf, type RateChoice } from "./draftAmount";
import type { ExpenseDraft } from "./draftExpense";
import { shareFields } from "./splitParts";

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

const splitOf = (d: ExpenseDraft, locale: string) => {
	const { splitMode: mode } = d;
	/** A part as it is sent: "2.0" and "2" are one. */
	const part = (text: string) => {
		const sent =
			mode === "EQUAL" ? null : shareFields(mode, text, locale, d.currency);
		return sent && "sharePercentage" in sent
			? Number(sent.sharePercentage)
			: (sent ?? text);
	};
	return [
		d.paidByKey,
		mode,
		mode === "EQUAL"
			? []
			: Object.entries(d.parts)
					.map(([key, text]) => [key, part(text)] as const)
					.sort(([a], [b]) => (a < b ? -1 : 1)),
		people(d),
	];
};

/** The rate as it is booked: a custom one is its number, typed or saved. */
const rateOf = (d: ExpenseDraft, locale: string) =>
	d.custom || d.rateType === "custom"
		? ["custom", customRateOf(d, locale)]
		: [d.rateType];

const fieldsIn = (locale: string): EditFields<ExpenseDraft, DraftField> => ({
	amount: {
		names: ["amountText", "currency"],
		saved: (d) => [
			amountMinor(d.amountText, locale, d.currency) ?? d.amountText,
			d.currency,
		],
	},
	rate: {
		names: RATE,
		saved: (d) => rateOf(d, locale),
		isOpen: (d) => !d.custom && d.rateType === null,
	},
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
		entered: (d) => splitOf(d, locale),
		// A set amount is in the expense's currency.
		saved: (d) => [
			...splitOf(d, locale),
			d.splitMode === "EXACT" ? d.currency : null,
		],
		// The phone can't change who is on it: parts for other people say nothing.
		fits: (mine, now) => people(mine) === people(now),
		// One nobody touched is not sent: the server scales it to the amount.
		isOpen: (d) => !d.splitTouched,
	},
});

/** Whether two drafts of one expense would save a field differently. */
export const differs = (
	field: DraftField,
	a: ExpenseDraft,
	b: ExpenseDraft,
	locale: string,
): boolean => savesDifferently(fieldsIn(locale)[field], a, b);

export const expenseMerge = (
	locale: string,
): Merge<ExpenseDraft, DraftField> => {
	const fields = fieldsIn(locale);
	return {
		fields,
		together: (forms) => {
			const { opened, mine } = forms;
			if (!currencyMoved(forms)) return [];
			// Set amounts add up to the total, in its currency: with a split of the
			// person's own they stay together. One they left alone follows the expense.
			return mine.splitMode === "EXACT" && isEntered(fields.split, opened, mine)
				? [["amount", "rate", "split"]]
				: [["amount", "rate"]];
		},
	};
};
