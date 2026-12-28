import type { Issue } from "@retrospend/device-server";
import { type Money, roundedMinor } from "@retrospend/domain/money-minor";
import { dayKey } from "@retrospend/domain/time-zone";

export type SetAside = Extract<Issue, { kind: "set_aside" }>;
type Row = SetAside["rows"][number];

export interface SetAsideWords {
	/** What the person called it; null when nothing of it has a name. */
	name: string | null;
	money: Money | null;
	/** yyyy-MM-dd, on the phone's calendar. */
	day: string | null;
	/** How many other rows of their own the choice holds. */
	more: number;
	/** What the restored server lost: the entry, a change of it, or that it was deleted. */
	lost: Row["change"];
}

const text = (value: unknown): string | null =>
	typeof value === "string" && value !== "" ? value : null;
const valuesOf = ({ mine, was }: Row) => mine ?? was ?? {};
const nameOf = (row: Row) => {
	const { title, name } = valuesOf(row);
	return text(title) ?? text(name);
};

/** Rows that hold others: a choice with one is told by it, a budget before its group. */
const HOLDERS: readonly string[] = ["EnvelopeGroup", "BudgetBook"];
const rankOf = ({ table }: Row) => HOLDERS.indexOf(table);

/**
 * A set-aside choice in the person's words. It is told by the row that has a
 * name, a budget or a group before what is in it, then by one that has an amount; rows that only follow from it (the legs
 * of an expense) are not counted.
 */
export function wordsOf({ rows }: Pick<SetAside, "rows">): SetAsideWords {
	const named = rows
		.filter((row) => nameOf(row) !== null)
		.sort((a, b) => rankOf(b) - rankOf(a));
	const main =
		named[0] ?? rows.find((row) => text(valuesOf(row).currency)) ?? rows[0];
	if (!main)
		return { name: null, money: null, day: null, more: 0, lost: "added" };
	const { amount, currency, date } = valuesOf(main);
	const code = text(currency);
	return {
		name: nameOf(main),
		money:
			code && text(amount)
				? { minor: roundedMinor(String(amount), code), currency: code }
				: null,
		day: text(date) ? dayKey(new Date(String(date))) : null,
		more: Math.max(0, named.length - 1),
		lost: main.change,
	};
}
