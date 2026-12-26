import {
	currencyMoved,
	type EditFields,
	isEntered,
	rebaseEdit,
	savesDifferently,
} from "@retrospend/domain/edit-rebase";
import { settleSave } from "@retrospend/domain/save-outcome";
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

export const FIELDS: EditFields<ExpenseDraft, DraftField> = {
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
	location: { names: ["location"], saved: (d) => d.location.trim() },
	spread: { names: ["spread"], saved: (d) => d.spread },
	exclude: {
		names: ["exclude", "excludeTouched", "excludeAuto"],
		saved: (d) => d.exclude,
	},
};

const differs = (f: DraftField, a: ExpenseDraft, b: ExpenseDraft) =>
	savesDifferently(FIELDS[f], a, b);

type Drafts = Record<"opened" | "mine" | "now", ExpenseDraft>;

function mergeOf(drafts: Drafts) {
	const { opened, mine, now } = drafts;
	const together: DraftField[][] = [];
	// Set amounts add up to the total, in its currency: with a split of the
	// person's own they stay together. One they left alone follows the expense.
	if (currencyMoved(drafts))
		together.push(
			isByAmount(mine) && isEntered(FIELDS.split, opened, mine)
				? ["amount", "rate", "split"]
				: ["amount", "rate"],
		);
	// The people of a split are the project's.
	if (differs("project", opened, mine) || differs("project", opened, now))
		together.push(["project", "split"]);
	return { ...drafts, fields: FIELDS, together };
}

/** `opened`: the expense as the sheet read it. `mine`: what the person made of it. `now`: as it is saved now. */
export const rebaseDraft = (drafts: Drafts) => rebaseEdit(mergeOf(drafts));

/** After a save nobody can tell of: what the expense read since says. */
export const settleDraft = (drafts: Drafts, isSameRow: boolean) =>
	settleSave({ ...mergeOf(drafts), isSameRow });
