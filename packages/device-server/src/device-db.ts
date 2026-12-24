/** @retrospend/device-db in the shape device-sync takes. */
import * as deviceDb from "@retrospend/device-db";
import type { DeviceDb, FullRow } from "./types";

/** Marks a book's months as needing computing again: the marks are not synced (inventory-plain.ts, BudgetDirty). */
const dirtyMark = (book: FullRow, id: number): FullRow => ({
	table: "BudgetDirty",
	id: String(id),
	row: {
		id: String(id),
		bookId: book.id,
		fromMonth: 0,
		createdAt: "1970-01-01T00:00:00.000Z",
	},
});

/**
 * A transaction ends itself, and a book that is loaded is marked as needing its
 * budget computed: `load` runs no trigger.
 */
export function createDeviceDb(): DeviceDb {
	const db = deviceDb.createDeviceDb();
	const marks = new Map<string, number>();
	const inner = new WeakMap<object, deviceDb.DeviceTx>();
	return {
		client: db.client,
		load(rows) {
			for (const row of rows) {
				db.load([row]);
				if (row.table !== "BudgetBook") continue;
				const mark = marks.get(row.id) ?? marks.size + 1;
				marks.set(row.id, mark);
				db.load([dirtyMark(row, mark)]);
			}
		},
		begin() {
			const tx = db.begin();
			const made = {
				commit: () => db.commit(tx),
				rollback: () => db.rollback(tx),
			};
			inner.set(made, tx);
			return made;
		},
		changesSince(tx) {
			const own = inner.get(tx);
			if (!own) throw new Error("Not a transaction of a device database");
			return db.changesSince(own);
		},
	};
}
