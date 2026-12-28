// Which rows name which: the one lookup from a row to whoever uses it. It is
// built from the inventory's foreign keys and from the ids that have none
// (ROW_IDS of api-contract), so a new column that names a row is in it, or
// fails the test of one of those two.
import {
	recordSpec,
	SEALED_COLUMNS_MODELS,
	SEALED_MODELS,
} from "@retrospend/api-contract/protection-inventory";
import { idsOfRow, ROW_IDS } from "@retrospend/api-contract/protection-row-ids";
import type { WireRow } from "@retrospend/api-contract/protection-rows";
import { MADE_AGAIN, namedBy } from "./aside";
import type { Row, Table, Tables } from "./keep-tables";
import { rowIdOf } from "./records";

export const nameOf = (table: string, rowId: string) => `${table}:${rowId}`;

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
for (const [column, { paths, history, preference }] of Object.entries(ROW_IDS))
	for (const to of history || preference ? [] : Object.values(paths).flat())
		LOOSE.set(to, (LOOSE.get(to) ?? new Set()).add(column.split(".")[0] ?? ""));

/** The rows this one uses. */
export const usedBy = (table: Table, row: Row): string[] => [
	...namedBy(table, row).map((ref) => nameOf(ref.table, String(ref.id))),
	...idsOfRow(table, row as WireRow).flatMap(({ id, targets, preference }) =>
		preference ? [] : targets.map((to) => nameOf(to, id)),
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
