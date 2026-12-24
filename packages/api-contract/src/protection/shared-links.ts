/**
 * The person's own links from shared costs: the category of an expense they
 * added, the category of their share, the envelope a project's shares are
 * charged to and the envelope of a balance they let go. The server never holds
 * one for a protected account. A link is a sealed record like any other: the
 * table and the row of that table's SEALED_COLUMNS (inventory.ts), which is
 * also the form turning protection on exports and turning it off restores.
 */
import {
	recordSpec,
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
 * without links, or a row whose link columns are all empty (its record, if
 * there is one, is deleted). The user row always has one.
 */
export function sharedLinkOf(
	table: string,
	row: Readonly<Record<string, unknown>>,
): WireRecord | null {
	if (!hasLinks(table)) return null;
	const targets = Object.keys(recordSpec(table).refs);
	if (targets.length > 0 && targets.every((column) => row[column] === null))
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
