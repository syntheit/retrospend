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
import type { Row, Table } from "../../device-db/src/table";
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

export function newDeviceDb(): DeviceDb {
	const { db, load, state } = createDeviceDb();
	const taken = new WeakMap<DeviceTx, typeof state>();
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
				commit() {},
				rollback: () => void Object.assign(state, at),
			};
			taken.set(tx, at);
			return tx;
		},
		changesSince(tx) {
			const from = taken.get(tx);
			if (!from) throw new Error("Not a snapshot of this database");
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
