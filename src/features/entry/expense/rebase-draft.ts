import {
	type EditFields,
	isEntered,
	isOtherCurrency,
	type Merge,
	savesDifferently,
} from "@retrospend/domain/edit-rebase";
import { splitKey } from "~/lib/shared-split-input";
import { type ExpenseDraft, isShared } from "./draft";

// An edit whose expense changed since its sheet opened: which of the draft's
// fields are one thing to a person, for the domain's merge.

export type DraftField =
	| "amount"
	| "rate"
	| "title"
	| "category"
	| "date"
	| "project"
	| "split"
	| "note"
	| "location"
	| "spread"
	| "exclude";

const BY = { amount: "exact", pct: "pct", shares: "shares" } as const;
const isByAmount = (d: ExpenseDraft) =>
	d.split === "custom" && d.by === "amount";
/** Who is on it, who paid and how it divides. */
const splitOf = (d: ExpenseDraft) => [
	d.youIncluded,
	d.others.map(splitKey).sort(),
	splitKey(d.paidBy),
	d.split,
	d.split === "custom"
		? [d.by, Object.entries(d[BY[d.by]]).sort(([a], [b]) => (a < b ? -1 : 1))]
		: null,
];
/** A personal expense that is saved takes no people. */
const fits = (mine: ExpenseDraft, now: ExpenseDraft) =>
	now.editing?.source !== "personal" || !isShared(mine);

const FIELDS: EditFields<ExpenseDraft, DraftField> = {
	amount: {
		names: ["amountText", "minor", "currency"],
		saved: (d) => [d.minor ?? d.amountText, d.currency],
	},
	rate: {
		names: ["rateType", "custom", "customText", "customRate", "savedRate"],
		saved: (d) =>
			d.custom || d.rateType === "custom"
				? ["custom", d.customRate]
				: [d.rateType],
		isOpen: (d) => !d.custom && d.rateType === null,
	},
	title: { names: ["title"], saved: (d) => d.title.trim() },
	category: {
		names: ["categoryId", "categoryTouched"],
		saved: (d) => d.categoryId,
	},
	date: { names: ["date"], saved: (d) => d.date },
	project: { names: ["projectId"], saved: (d) => d.projectId, fits },
	split: {
		names: [
			"youIncluded",
			"others",
			"paidBy",
			"outsidePayer",
			"split",
			"by",
			"exact",
			"pct",
			"shares",
		],
		entered: splitOf,
		// A set amount is in the expense's currency.
		saved: (d) => [...splitOf(d), isByAmount(d) ? d.currency : null],
		fits,
	},
	note: { names: ["note"], saved: (d) => d.note.trim() },
	// A shared expense keeps no location, spread or exclusion.
	location: {
		names: ["location"],
		saved: (d) => (isShared(d) ? "" : d.location.trim()),
	},
	spread: { names: ["spread"], saved: (d) => (isShared(d) ? "one" : d.spread) },
	exclude: {
		names: ["exclude", "excludeTouched", "excludeAuto"],
		saved: (d) => !isShared(d) && d.exclude,
	},
};

const differs = (f: DraftField, a: ExpenseDraft, b: ExpenseDraft) =>
	savesDifferently(FIELDS[f], a, b);

export const EXPENSE: Merge<ExpenseDraft, DraftField> = {
	fields: FIELDS,
	together: (forms) => {
		const { opened, mine, now } = forms;
		const groups: DraftField[][] = [];
		// Set amounts add up to the total, in its currency: with a split of the
		// person's own they stay together. One they left alone follows the expense.
		if (isOtherCurrency(forms))
			groups.push(
				isByAmount(mine) && isEntered(FIELDS.split, opened, mine)
					? ["amount", "rate", "split"]
					: ["amount", "rate"],
			);
		// The people of a split are the project's.
		if (differs("project", opened, mine) || differs("project", opened, now))
			groups.push(["project", "split"]);
		return groups;
	},
};
