/**
 * The person's own links from shared costs: the category of an expense they
 * added, the category of their share and where it came from, how a project's
 * shares count in their budget and on which envelope, and the envelope of a
 * balance they let go. Whatever writes one of them on the phone (a share's
 * category, a category merge or delete, a project's routing, an envelope merge)
 * writes these columns only, so its record is always the whole link. The server never holds
 * one for a protected account. A link is a sealed record like any other: the
 * table and the row of that table's SEALED_COLUMNS (inventory.ts), which is
 * also the form turning protection on exports and turning it off restores.
 */
import {
	SEALED_COLUMNS,
	type SealedColumns,
	type SealedColumnsModel,
} from "./inventory";
import { toWireRow, type WireRecord } from "./row-wire";
import { completeRow, type SharedRow } from "./shared-rows";

const SPECS: Readonly<Record<string, SealedColumns>> = SEALED_COLUMNS;

const hasLinks = (table: string): table is SealedColumnsModel =>
	Object.hasOwn(SPECS, table);

/**
 * The link record of one whole row, or null when it carries none: a table
 * without links, or a row whose link columns all hold their cleared value (its
 * record, if there is one, is deleted). Any other value makes a record, also
 * one that names nothing: a project left out of the budget, or a share whose
 * category was deleted after the person picked it. The user row always has one.
 */
export function sharedLinkOf(
	table: string,
	row: Readonly<Record<string, unknown>>,
): WireRecord | null {
	if (!hasLinks(table)) return null;
	const cleared = Object.entries(SPECS[table]?.cleared ?? {});
	if (table !== "User" && cleared.every(([column, v]) => row[column] === v))
		return null;
	return { table, row: toWireRow(table, row) };
}

/**
 * Shared rows as the phone's database loads them: every column of the table,
 * with the person's links laid over their own rows. This is the only place
 * that does it. A link record holds a few columns, so it is never loaded by
 * itself. A row without a link gets the empty values; a link whose row is not
 * here (the person left the project) is ignored and stays in the vault.
 */
export function withSharedLinks<R extends SharedRow>(
	rows: readonly R[],
	links: readonly WireRecord[],
): (Omit<R, "row"> & { row: Record<string, unknown> })[] {
	const byRow = new Map(links.map((l) => [`${l.table}:${l.row.id}`, l.row]));
	return rows.map((r) => ({
		...r,
		row: {
			...completeRow(r.table, r.row),
			...SPECS[r.table]?.cleared,
			...byRow.get(`${r.table}:${r.row.id}`),
		},
	}));
}
