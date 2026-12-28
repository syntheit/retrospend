// The rows of the device database as a Keep reads and writes them, in the
// inventory's wire form.
import { recordSpec } from "@retrospend/api-contract/protection-inventory";
import {
	fromWireRow,
	toWireRow,
	type WireRow,
} from "@retrospend/api-contract/protection-rows";
import type { DeviceDb, FullRow, RowChange, SetAsideRow } from "./types";

export type Row = FullRow["row"];
export type Table = SetAsideRow["table"];
type Args = Record<string, unknown>;
type Client = Record<string, Record<string, (args: Args) => Promise<unknown>>>;

/** Why a choice is not kept, or not taken out again. */
export class CannotKeep extends Error {
	constructor(readonly code: string) {
		super(code);
	}
}

/** Of a row that is not in the database: nobody here can say whether it is gone. */
export type IsUnknown = (table: string, key: Row) => boolean;
/** A row it needs is not in the database. */
export const missing = (isUnknown: IsUnknown, table: string, key: Row) =>
	new CannotKeep(isUnknown(table, key) ? "record_unreadable" : "not_found");

/** What a check of the database wants beside a column that is empty: no envelope sweeps to nowhere. */
const BESIDE_NONE: Readonly<Record<string, Row>> = {
	leftoverSweepToId: { leftoverRule: "CARRY" },
};
/** The values of a row that names nothing in these columns for now, as rows that name each other go in and out one by one. */
export const emptied = (columns: readonly string[]): Row =>
	Object.assign({}, ...columns.map((c) => ({ [c]: null, ...BESIDE_NONE[c] })));

export function tablesOf(db: DeviceDb) {
	const client = db.client as Client;
	const call = (table: Table, name: string, args: Args) => {
		const run = client[`${table[0]?.toLowerCase()}${table.slice(1)}`]?.[name];
		if (!run) throw new CannotKeep("cannot_keep");
		return run(args);
	};
	const keyOf = (table: Table, row: Row) =>
		Object.fromEntries(recordSpec(table).key.map((c) => [c, row[c]]));
	const wire = (table: Table, stored: unknown) =>
		toWireRow(table, stored as Row) as Row;
	return {
		async find(table: Table, key: Row): Promise<Row | null> {
			const where = keyOf(table, key);
			const stored = await call(table, "findFirst", { where });
			return stored ? wire(table, stored) : null;
		},
		has: async (table: Table, key: Row) =>
			(await call(table, "findFirst", { where: key })) !== null,
		async all(table: Table, where: Args): Promise<Row[]> {
			const rows = (await call(table, "findMany", { where })) as unknown[];
			return rows.map((row) => wire(table, row));
		},
		create: (table: Table, row: Row) =>
			call(table, "create", { data: fromWireRow(table, row as WireRow) }),
		remove: (table: Table, row: Row) =>
			call(table, "deleteMany", { where: keyOf(table, row) }),
		/** Writes these columns of `row`; the row's stamp is the action's time. */
		write(table: Table, row: Row, columns: readonly string[], at: string) {
			const values = fromWireRow(table, row as WireRow);
			const data: Args = Object.fromEntries(columns.map((c) => [c, values[c]]));
			if ("updatedAt" in recordSpec(table).columns)
				data.updatedAt = new Date(at);
			return call(table, "updateMany", { where: keyOf(table, row), data });
		},
	};
}
export type Tables = ReturnType<typeof tablesOf>;

/** The row as the database has it now, if it does. */
export const findRow = (db: DeviceDb, table: Table, key: Row) =>
	tablesOf(db).find(table, key);

/** Whether every one of these rows is there. */
export async function areThere(
	db: DeviceDb,
	rows: readonly { table: string; key: Row }[],
): Promise<boolean> {
	const tables = tablesOf(db);
	for (const { table, key } of rows)
		if (!(await tables.has(table as Table, key))) return false;
	return true;
}

/** Deletes a row that is there, with what the database deletes along. */
export async function removeRow(
	db: DeviceDb,
	{ table, before }: RowChange,
): Promise<void> {
	await tablesOf(db).remove(table as Table, before ?? {});
}

export async function isAnyThere(
	db: DeviceDb,
	rows: readonly { table: string; key: Row }[],
): Promise<boolean> {
	for (const row of rows) if (await areThere(db, [row])) return true;
	return false;
}
