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
 * Shared rows with the person's links laid over them, ready for the services
 * that run on the phone. This is the only place that does it. A row without a
 * link gets the empty values; a link whose row is not here (the person left
 * the project) is ignored and stays in the vault. Every row on the phone is
 * open, so the user row says protection is off: the services then answer as
 * they do for an account whose personal rows the server can read.
 */
export function withSharedLinks<
	R extends { table: string; row: Readonly<Record<string, unknown>> },
>(rows: readonly R[], links: readonly WireRecord[]): R[] {
	const byRow = new Map(links.map((l) => [`${l.table}:${l.row.id}`, l.row]));
	return rows.map((r) => {
		const spec = SPECS[r.table];
		if (!spec) return r;
		return {
			...r,
			row: {
				...r.row,
				...spec.cleared,
				...byRow.get(`${r.table}:${r.row.id}`),
				...(r.table === "User" && { protectionState: "OFF" }),
			},
		};
	});
}
