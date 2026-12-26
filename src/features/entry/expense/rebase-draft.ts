import {
	currencyMoved,
	type EditFields,
	isStored,
	rebaseEdit,
	savesDifferently,
} from "@retrospend/domain/edit-rebase";
import { splitKey } from "~/lib/shared-split-input";
import type { ExpenseDraft } from "./draft";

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
/** How a custom split divides; a set amount is in the expense's currency. */
const partsOf = (d: ExpenseDraft) =>
	d.split === "custom"
		? [
				d.by,
				isByAmount(d) ? d.currency : null,
				Object.entries(d[BY[d.by]]).sort(([a], [b]) => (a < b ? -1 : 1)),
			]
		: null;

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
	},
	title: { names: ["title"], saved: (d) => d.title.trim() },
	category: {
		names: ["categoryId", "categoryTouched"],
		saved: (d) => d.categoryId,
	},
	date: { names: ["date"], saved: (d) => d.date },
	project: { names: ["projectId"], saved: (d) => d.projectId },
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
		saved: (d) => [
			d.youIncluded,
			d.others.map(splitKey).sort(),
			splitKey(d.paidBy),
			d.split,
			partsOf(d),
		],
	},
	note: { names: ["note"], saved: (d) => d.note.trim() },
	location: { names: ["location"], saved: (d) => d.location.trim() },
	spread: { names: ["spread"], saved: (d) => d.spread },
	exclude: {
		names: ["exclude", "excludeTouched", "excludeAuto"],
		saved: (d) => d.exclude,
	},
};

/** Whether two drafts of one expense would save a field differently. */
export const differs = (f: DraftField, a: ExpenseDraft, b: ExpenseDraft) =>
	savesDifferently(FIELDS[f], a, b);

type Drafts = Record<"opened" | "mine" | "now", ExpenseDraft>;

/** `opened`: the expense as the sheet read it. `mine`: what the person made of it. `now`: as it is saved now. */
export function rebaseDraft(drafts: Drafts) {
	const { opened, mine, now } = drafts;
	const together: DraftField[][] = [];
	if (currencyMoved(drafts))
		together.push(
			isByAmount(mine) || isByAmount(now)
				? ["amount", "rate", "split"]
				: ["amount", "rate"],
		);
	// The people of a split are the project's.
	if (differs("project", opened, mine) || differs("project", opened, now))
		together.push(["project", "split"]);
	return rebaseEdit({ ...drafts, fields: FIELDS, together });
}

/** Whether the expense now holds what a save sent that nobody answered. Saving fills in a rate type that was never picked. */
export const wentThrough = (
	drafts: Record<"opened" | "sent" | "now", ExpenseDraft>,
) => isStored({ ...drafts, fields: FIELDS, mayFill: ["rate"] });
