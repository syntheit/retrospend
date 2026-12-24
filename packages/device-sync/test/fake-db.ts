/**
 * The device database of the frozen interface over packages/device-db's
 * tables, until that package offers it. A table is copied on its first write,
 * so a snapshot is the list of tables.
 */
import {
	isRecordModel,
	SEALED_TABLES,
} from "@retrospend/api-contract/protection-inventory";
import { toWireRow } from "@retrospend/api-contract/protection-rows";
import { createDeviceDb } from "../../device-db/src/client";
import { modelOf, type Row, type Table } from "../../device-db/src/table";
import type { DeviceDb, DeviceTx, FullRow, RowChange } from "../src/types";

const json = (row: Row) =>
	JSON.parse(
		JSON.stringify(row, (_, v) => (typeof v === "bigint" ? v.toString() : v)),
	) as Row;

/** A stored row as the interface carries it. */
export const fullRow = (table: string, row: Row): FullRow["row"] =>
	isRecordModel(table) && Object.hasOwn(SEALED_TABLES, table)
		? toWireRow(table, row)
		: json(row);

/** A stored row for a test that names only the columns it cares about; the rest are the schema's defaults. */
export function wholeRow(
	table: string,
	columns: { id: string } & FullRow["row"],
): FullRow {
	const rest = Object.entries(modelOf(table).fields).map(([name, field]) => [
		name,
		field.default?.value ??
			(field.type === "DateTime" && !field.optional
				? "1970-01-01T00:00:00.000Z"
				: field.list
					? []
					: null),
	]);
	return {
		table,
		id: columns.id,
		row: { ...Object.fromEntries(rest), ...columns },
	};
}

export function newDeviceDb(): DeviceDb {
	const { db, load, state } = createDeviceDb();
	const open: { tx: DeviceTx; at: typeof state }[] = [];
	const indexOf = (tx: DeviceTx) => {
		const n = open.findIndex((s) => s.tx === tx);
		if (n < 0) throw new Error("This snapshot has ended");
		return n;
	};
	return {
		client: db,
		load(rows) {
			const byTable = new Map<string, Row[]>();
			for (const { table, row } of rows)
				byTable.set(table, [...(byTable.get(table) ?? []), row]);
			for (const [table, list] of byTable) {
				state[table] = (state[table] as Table).clone();
				load(table, list);
			}
		},
		begin() {
			const at = { ...state };
			const tx: DeviceTx = {
				commit() {
					open.length = indexOf(tx);
				},
				rollback() {
					open.length = indexOf(tx);
					Object.assign(state, at);
				},
			};
			open.push({ tx, at });
			return tx;
		},
		changesSince(tx) {
			const from = open[indexOf(tx)]?.at as typeof state;
			const out: RowChange[] = [];
			for (const [table, now] of Object.entries(state)) {
				const old = from[table] as Table;
				if (old === now) continue;
				for (const key of new Set([...old.rows.keys(), ...now.rows.keys()])) {
					const [a, b] = [old.rows.get(key), now.rows.get(key)];
					if (a === b) continue;
					const before = a ? fullRow(table, a) : null;
					const after = b ? fullRow(table, b) : null;
					if (JSON.stringify(before) !== JSON.stringify(after))
						out.push({ table, id: key, before, after });
				}
			}
			return out;
		},
	};
}
