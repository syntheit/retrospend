// The device database and the snapshot under it. It holds the view: the
// confirmed rows with the pending actions run on top. `base` is the confirmed
// rows alone, one rollback away.
import { SEALED_COLUMNS } from "@retrospend/api-contract/protection-inventory";
import type { ActionLog } from "./action-log";
import type { Held, HeldRecords } from "./held";
import { UNDO_TABLE } from "./plan";
import { placeOf } from "./records";
import type { DeviceTx, FullRow, Host } from "./types";

const PLAIN = "plain:";
type PlainRows = "shared" | "rates";

const rowOf = (record: Held | undefined): FullRow | null => {
	const place = record?.p && placeOf(record.p);
	return place && record.p?.row
		? {
				table: place.table,
				id: place.rowId,
				row: record.p.row as FullRow["row"],
			}
		: null;
};

export type Rows = Awaited<ReturnType<typeof openRows>>;

export async function openRows(
	host: Pick<Host, "cache" | "newDb">,
	held: HeldRecords,
	log: ActionLog,
) {
	/** Rows the server still owns, as JSON lists. */
	const plain = new Map<string, string>();
	/** Records the database did not take. */
	const refused = new Set<string>();
	let db = host.newDb();
	let base = db.begin();
	/** `rows`: only good for a rollback to the confirmed rows. `none`: nothing to rely on. */
	let state: "view" | "rows" | "none" = "none";

	const plainRows = (name: PlainRows) =>
		JSON.parse(plain.get(PLAIN + name) ?? "[]") as FullRow[];

	async function load(): Promise<void> {
		plain.clear();
		for (const [key, value] of await host.cache.entries(PLAIN))
			plain.set(key, value);
		state = "none";
	}

	/** Puts confirmed rows in. One the database does not take does not keep the others out. */
	function fill(rows: ReadonlyMap<string, FullRow>) {
		for (const id of rows.keys()) refused.delete(id);
		try {
			db.load(rows.values());
		} catch {
			for (const [id, row] of rows)
				try {
					db.load([row]);
				} catch {
					refused.add(id);
				}
		}
	}

	/** A new database with every confirmed row. */
	function reload() {
		refused.clear();
		const shared = plainRows("shared");
		const at = new Map(shared.map((r) => [`${r.table}:${r.id}`, r]));
		const own = new Map<string, FullRow>();
		for (const [id, record] of held.records) {
			const row = rowOf(record);
			if (!row) continue;
			if (!Object.hasOwn(SEALED_COLUMNS, row.table)) own.set(id, row);
			else {
				// The person's own columns of a row that others see too.
				const whole = at.get(`${row.table}:${row.id}`);
				if (whole) own.set(id, { ...row, row: { ...whole.row, ...row.row } });
			}
		}
		db = host.newDb();
		db.load(plainRows("rates"));
		db.load(shared);
		fill(own);
		db.load([...log.undo].map(([id, row]) => ({ table: UNDO_TABLE, id, row })));
		base = db.begin();
		state = "rows";
	}

	/** Puts records whose content is new on top of the confirmed rows. */
	function refresh(ids: readonly string[]) {
		const rows = new Map<string, FullRow>();
		for (const id of ids) {
			const row = rowOf(held.records.get(id));
			if (!row || Object.hasOwn(SEALED_COLUMNS, row.table)) return reload();
			rows.set(id, row);
		}
		state = "none";
		base.rollback();
		fill(rows);
		base = db.begin();
		state = "rows";
	}

	/** Back to the confirmed rows. */
	function confirmed() {
		if (state === "none") return reload();
		base.rollback();
		base = db.begin();
		state = "rows";
	}

	await load();
	return {
		load,
		refused: refused as ReadonlySet<string>,
		db: () => db,
		isView: () => state === "view",
		confirmed,
		refresh: (ids: readonly string[]) =>
			state === "none" ? reload() : refresh(ids),
		/** The pending actions were run on the confirmed rows. */
		viewBuilt() {
			state = "view";
		},
		/** What was run up to `tip` is confirmed now; what came after it runs again when the view is next used. */
		confirm(tip: DeviceTx) {
			tip.rollback();
			base.commit();
			base = db.begin();
			state = "rows";
		},
		/** The next use loads everything again. */
		forget() {
			state = "none";
		},
		plainRows,
		hasShared: () => plain.has(`${PLAIN}shared`),
		/** Keeps what the server gave; answers whether the shared rows or a rate changed. */
		async keepPlain(shared: FullRow[], newer: FullRow[]): Promise<boolean> {
			const next = JSON.stringify(shared);
			if (next === plain.get(`${PLAIN}shared`) && newer.length === 0)
				return false;
			const rates = new Map(
				[...plainRows("rates"), ...newer].map((r) => [r.id, r]),
			);
			const entries: [string, string][] = [
				[`${PLAIN}shared`, next],
				[`${PLAIN}rates`, JSON.stringify([...rates.values()])],
			];
			await host.cache.commit(entries);
			for (const [key, value] of entries) plain.set(key, value);
			state = "none";
			return true;
		},
	};
}
