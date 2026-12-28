// Which rows name which: the one lookup from a row to whoever uses it. It is
// built from the inventory's foreign keys and from the ids that have none
// (ROW_IDS of api-contract), so a new column that names a row is in it, or
// fails the test of one of those two.
import {
	recordSpec,
	SEALED_COLUMNS_MODELS,
	SEALED_MODELS,
} from "@retrospend/api-contract/protection-inventory";
import {
	idsOfRow,
	isNoUse,
	ROW_IDS,
} from "@retrospend/api-contract/protection-row-ids";
import type { WireRow } from "@retrospend/api-contract/protection-rows";
import type { Row, Table, Tables } from "./keep-tables";
import { rowIdOf } from "./records";

export const nameOf = (table: string, rowId: string) => `${table}:${rowId}`;
/** The table and the id in such a name. */
export const placeIn = (name: string): [table: string, rowId: string] => {
	const at = name.indexOf(":");
	return [name.slice(0, at), name.slice(at + 1)];
};

/** Rows made from other rows when a budget is read or a month closes: the phones make them again. */
export const MADE_AGAIN: readonly string[] = ["MonthClose", "BudgetRowValue"];

/** The rows a row names, by column. */
export const namedBy = (table: string, row: Row) =>
	Object.entries(recordSpec(table as Table).refs).flatMap(([column, to]) =>
		typeof row[column] === "string" && to !== "User"
			? [{ column, table: to, id: row[column] }]
			: [],
	);

/**
 * Every table whose rows can use another. Not the rows the app makes again by
 * itself. Nor the pictures of accounts: one says nothing without its account,
 * whose `iconKind` it goes with, is left there when that goes, and is found by
 * its id once that is back (device-db, model.ts).
 */
const USERS: readonly Table[] = [
	...SEALED_MODELS,
	...SEALED_COLUMNS_MODELS,
].filter((table) => !MADE_AGAIN.includes(table));

/** The tables that name one of these without a foreign key, by the table they name. */
const LOOSE = new Map<string, Set<string>>();
for (const [column, { paths }] of Object.entries(ROW_IDS))
	for (const to of isNoUse(column) ? [] : Object.values(paths).flat())
		LOOSE.set(to, (LOOSE.get(to) ?? new Set()).add(column.split(".")[0] ?? ""));

/** The rows this one uses. */
export const usedBy = (table: Table, row: Row): string[] => [
	...namedBy(table, row).map((ref) => nameOf(ref.table, String(ref.id))),
	...idsOfRow(table, row as WireRow).flatMap((named) =>
		named.isNoUse ? [] : named.targets.map((to) => nameOf(to, named.id)),
	),
];

/** The rows of the database that use one of these, each with all it uses. */
export async function usersOf(
	tables: Tables,
	rows: readonly { table: string; rowId: string }[],
): Promise<Map<string, string[]>> {
	const wanted = new Set(rows.map(({ table, rowId }) => nameOf(table, rowId)));
	const ids = new Map<string, string[]>();
	for (const { table, rowId } of rows)
		ids.set(table, [...(ids.get(table) ?? []), rowId]);
	const found = new Map<string, string[]>();
	for (const table of USERS) {
		const named = Object.entries(recordSpec(table).refs).flatMap(
			([column, to]) => {
				const some = ids.get(to);
				return some ? [{ [column]: { in: some } }] : [];
			},
		);
		// An id inside a list or a JSON column is not asked for by a query.
		const isLoose = [...ids.keys()].some((to) => LOOSE.get(to)?.has(table));
		if (named.length === 0 && !isLoose) continue;
		for (const row of await tables.all(table, isLoose ? {} : { OR: named })) {
			const uses = usedBy(table, row);
			if (uses.some((name) => wanted.has(name)))
				found.set(nameOf(table, rowIdOf(table, row as WireRow)), uses);
		}
	}
	return found;
}

/**
 * The new rows among these that use each other, by however many rows between
 * them, as pairs: a budget has a default envelope, that may be in a group, and
 * the group names its main one.
 */
export function inRings(
	rows: readonly {
		table: Table;
		rowId: string;
		change: string;
		mine: Row | null;
	}[],
): [string, string][] {
	const uses = new Map<string, readonly string[]>();
	for (const { table, rowId, change, mine } of rows)
		if (change === "added" && mine)
			uses.set(nameOf(table, rowId), usedBy(table, mine));
	// What uses none of them, or is used by none, is in no ring. Few are left.
	for (let left = -1; left !== uses.size; ) {
		left = uses.size;
		const used = new Set([...uses.values()].flat());
		for (const [name, to] of uses)
			if (!used.has(name) || !to.some((one) => uses.has(one)))
				uses.delete(name);
	}
	const reach = new Map(
		[...uses].map(([name, to]) => {
			const seen = new Set(to);
			for (const one of seen)
				for (const next of uses.get(one) ?? []) seen.add(next);
			return [name, seen] as const;
		}),
	);
	return [...reach].flatMap(([name, to]) =>
		[...to].flatMap((other): [string, string][] =>
			other !== name && reach.get(other)?.has(name) ? [[name, other]] : [],
		),
	);
}
