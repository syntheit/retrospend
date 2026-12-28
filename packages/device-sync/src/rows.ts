// The device database and the snapshot under it. It holds the view: the
// confirmed rows with the pending actions run on top. `base` is the confirmed
// rows alone, one rollback away.
import { SEALED_COLUMNS } from "@retrospend/api-contract/protection-inventory";
import {
	completeRecord,
	type WireRecord,
} from "@retrospend/api-contract/protection-rows";
import { withSharedLinks } from "@retrospend/api-contract/protection-shared-links";
import type { SharedRow } from "@retrospend/api-contract/protection-shared-rows";
import type { ActionLog } from "./action-log";
import type { Held, HeldRecords } from "./held";
import type { LeasedCache } from "./lease";
import { UNDO_TABLE } from "./plan";
import { placeOf } from "./records";
import type { DeviceTx, FullRow, Host, RowEdits } from "./types";

const SHARED = "plain:shared";

const rowOf = (record: Held | undefined): FullRow | null => {
	const place = record?.p && placeOf(record.p);
	return place && record.p?.row
		? {
				table: place.table,
				id: place.rowId,
				row: completeRecord(record.p as unknown as WireRecord).row,
			}
		: null;
};

export type Rows = Awaited<ReturnType<typeof openRows>>;

export async function openRows(
	host: Pick<Host, "newDb" | "holdTogether"> & { cache: LeasedCache },
	held: HeldRecords,
	log: ActionLog,
) {
	/** The shared rows, as a JSON list; the rates are the action log's (log.rates). */
	let shared: string | null = null;
	/** The rates the database holds. */
	let ratesIn: string | undefined;
	/** Records the database did not take. */
	const refused = new Set<string>();
	let db = host.newDb();
	/** `rows`: only good for a rollback to the confirmed rows. `none`: nothing to rely on. */
	let state: "view" | "rows" | "none" = "none";
	/** What makes the rows hold together without the lost ones; null when they changed since. */
	let loose: RowEdits | null = null;

	/** The database each open snapshot is of: one that was given up has nothing left to commit or roll back. */
	const databaseOf = new WeakMap<DeviceTx, typeof db>();
	const isCurrent = (tx: DeviceTx) => databaseOf.get(tx) === db;
	function begin(): DeviceTx {
		const tx = db.begin();
		databaseOf.set(tx, db);
		return tx;
	}
	let base = begin();

	async function load(): Promise<void> {
		shared = (await host.cache.entries(SHARED))[0]?.[1] ?? null;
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
		loose = null;
		refused.clear();
		const rows = JSON.parse(shared ?? "[]") as SharedRow[];
		const at = new Map(rows.map((r) => [`${r.table}:${r.row.id}`, r]));
		const own = new Map<string, FullRow>();
		for (const [id, record] of held.records) {
			const row = rowOf(record);
			if (!row) continue;
			if (!Object.hasOwn(SEALED_COLUMNS, row.table)) own.set(id, row);
			else {
				// The person's own columns of a row that others see too.
				const whole = at.get(`${row.table}:${row.id}`);
				const [linked] = whole
					? withSharedLinks([whole], [row as unknown as WireRecord])
					: [];
				if (linked) own.set(id, { ...linked, id: row.id });
			}
		}
		db = host.newDb();
		db.load(log.rates()?.rows ?? []);
		ratesIn = log.rates()?.id;
		db.load(
			withSharedLinks(rows, []).map((r) => ({ ...r, id: String(r.row.id) })),
		);
		fill(own);
		db.load([...log.undo].map(([id, row]) => ({ table: UNDO_TABLE, id, row })));
		base = begin();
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
		loose = null;
		base.rollback();
		fill(rows);
		base = begin();
		state = "rows";
	}

	/** Back to the confirmed rows. */
	function confirmed() {
		if (state === "none") return reload();
		loose = null;
		base.rollback();
		base = begin();
		state = "rows";
	}

	await load();
	return {
		load,
		refused: refused as ReadonlySet<string>,
		db: () => db,
		begin,
		commit(tx: DeviceTx) {
			loose = null;
			if (isCurrent(tx)) tx.commit();
		},
		/** For one read, whose snapshot is open and is rolled back after it: the rows without what hangs on a lost one. */
		loosen(): RowEdits["made"] {
			loose ??= host.holdTogether?.(db) ?? { put: [], drop: [], made: [] };
			db.unload(loose.drop);
			db.load(loose.put);
			return loose.made;
		},
		rollback(tx: DeviceTx) {
			if (isCurrent(tx)) tx.rollback();
		},
		/**
		 * Gives the database up: a run that broke off in it may have left a
		 * transaction open for good. The next use loads the stored rows into a new
		 * one, and what still holds a snapshot of the old one changes nothing.
		 */
		giveUp() {
			db = host.newDb();
			base = begin();
			state = "none";
		},
		/** Other rates hold since the database was filled. */
		isPricedOld: () => state !== "none" && ratesIn !== log.rates()?.id,
		isView: () => state === "view",
		confirmed,
		refresh: (ids: readonly string[]) =>
			state === "none" ? reload() : refresh(ids),
		/** The pending actions were run on the confirmed rows. */
		viewBuilt() {
			state = "view";
		},
		/** The next use loads everything again. */
		forget() {
			state = "none";
		},
		hasShared: () => shared !== null,
		/** The person's home currency, by the shared rows. */
		homeCurrency(): string {
			const all = JSON.parse(shared ?? "[]") as SharedRow[];
			const user = all.find(({ table }) => table === "User");
			return String(user?.row.homeCurrency ?? "");
		},
		/** Keeps the shared rows the server gave; answers whether they changed. */
		async keepShared(given: FullRow[]): Promise<boolean> {
			const next = JSON.stringify(given);
			if (next === shared) return false;
			await host.cache.commit([[SHARED, next]]);
			shared = next;
			state = "none";
			return true;
		},
	};
}
