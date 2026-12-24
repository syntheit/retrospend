/**
 * The device database: every held table in memory, behind the Prisma calls the
 * server's services make. Rows come in with `load` and go out with
 * `changesSince`; nothing here reads a disk or a network.
 */
import { clientOver } from "./client";
import type { State } from "./filter";
import { known, MODELS, modelOf, type Row, Unsupported } from "./model";
import { pkOf, Table } from "./table";
import { storedOf, wireOf } from "./values";
import { View } from "./view";

/** One row: the model's name, its primary key as text, and every column in the inventory's wire form. */
export interface FullRow {
	table: string;
	id: string;
	row: Record<string, unknown>;
}

export interface RowChange {
	table: string;
	id: string;
	before: FullRow["row"] | null;
	after: FullRow["row"] | null;
}

declare const transaction: unique symbol;
/** A snapshot to commit or roll back. */
export interface DeviceTx {
	readonly [transaction]: true;
}

export interface DeviceDb {
	/** The Prisma-shaped client the services get. */
	readonly client: Record<string, unknown>;
	/** Puts rows in as they are: no trigger, no check, no default. A held row with the same key is replaced. */
	load(rows: Iterable<FullRow>): void;
	/** Takes rows out as they are, for a record that was deleted elsewhere. */
	unload(rows: Iterable<Pick<FullRow, "table" | "id">>): void;
	begin(): DeviceTx;
	commit(tx: DeviceTx): void;
	/** Puts the tables back as `begin` found them. */
	rollback(tx: DeviceTx): void;
	/** Each row that differs from what `begin` found, whoever changed it: a write, a cascade or a trigger. */
	changesSince(tx: DeviceTx): RowChange[];
}

export function createDeviceDb(): DeviceDb {
	const tables: State = Object.fromEntries(
		Object.values(MODELS).map((m) => [m.name, new Table(m)]),
	);
	const snapshots: { tx: DeviceTx; tables: State }[] = [];
	let open = 0;

	/** Puts a view's tables in place. One a second writer changed meanwhile refuses, as Postgres would. */
	const publish = (view: View, before: State) => {
		const written = Object.keys(tables).filter(
			(name) => view.state[name] !== before[name],
		);
		if (written.some((name) => tables[name] !== before[name]))
			throw known("P2034", "Transaction write conflict", {});
		for (const name of written) tables[name] = view.state[name] as Table;
	};
	const client = clientOver({
		view: () => new View(tables),
		write: (run) => {
			const before = { ...tables };
			const view = new View({ ...tables });
			const out = run(view);
			publish(view, before);
			return out;
		},
	});

	/** Interactive transactions take turns, so two never write over each other. */
	let last: Promise<unknown> = Promise.resolve();
	client.$transaction = (work: unknown) => {
		if (typeof work !== "function")
			return Promise.reject(new Unsupported("$transaction([...])"));
		const mine = last.then(async () => {
			open += 1;
			try {
				const before = { ...tables };
				const view = new View({ ...tables });
				const tx = clientOver({ view: () => view, write: (run) => run(view) });
				const out: unknown = await work(tx);
				publish(view, before);
				return out;
			} finally {
				open -= 1;
			}
		});
		last = mine.catch(() => undefined);
		return mine;
	};

	const assertIdle = (what: string) => {
		if (open) throw new Error(`Cannot ${what} while a transaction is open`);
	};
	const indexOf = (tx: DeviceTx) => {
		const at = snapshots.findIndex((s) => s.tx === tx);
		if (at < 0) throw new Error("This device transaction has ended");
		return at;
	};
	/** Edits tables outside any write; a snapshot keeps the copy it took. */
	const edit = (what: string, name: string): Table => {
		assertIdle(what);
		const m = modelOf(name);
		const held = tables[m.name] as Table;
		if (!snapshots.some((s) => s.tables[m.name] === held)) return held;
		const copy = held.clone();
		tables[m.name] = copy;
		return copy;
	};

	return {
		client,
		load(rows) {
			for (const { table, row } of rows) {
				const t = edit("load rows", table);
				const stored = storedOf(t.model, row);
				t.put(pkOf(t.model, stored), stored);
			}
		},
		unload(rows) {
			for (const { table, id } of rows) edit("unload rows", table).drop(id);
		},
		begin() {
			assertIdle("begin");
			const tx = Object.freeze({}) as DeviceTx;
			snapshots.push({ tx, tables: { ...tables } });
			return tx;
		},
		commit(tx) {
			assertIdle("commit");
			snapshots.length = indexOf(tx);
		},
		rollback(tx) {
			assertIdle("roll back");
			const at = indexOf(tx);
			Object.assign(tables, snapshots[at]?.tables);
			snapshots.length = at;
		},
		changesSince(tx) {
			const before = snapshots[indexOf(tx)]?.tables as State;
			return Object.keys(tables).flatMap((name) =>
				tableChanges(before[name] as Table, tables[name] as Table),
			);
		},
	};
}

/** The tables a device holds, by model name. */
export const HELD_TABLES: readonly string[] = Object.keys(MODELS);

/** A row as a Prisma client reads it, as `load` takes it. */
export function fullRow(table: string, row: Row): FullRow {
	const m = modelOf(table);
	return { table, id: pkOf(m, row), row: wireOf(m, row) };
}

const same = (a: Row, b: Row) => JSON.stringify(a) === JSON.stringify(b);

function tableChanges(before: Table, after: Table): RowChange[] {
	if (before === after) return [];
	const m = after.model;
	const out: RowChange[] = [];
	for (const [id, row] of after.rows) {
		const old = before.rows.get(id);
		if (old === row) continue;
		const change = {
			table: m.name,
			id,
			before: old ? wireOf(m, old) : null,
			after: wireOf(m, row),
		};
		// Written and put back: nothing changed.
		if (!change.before || !same(change.before, change.after)) out.push(change);
	}
	for (const [id, old] of before.rows)
		if (!after.rows.has(id))
			out.push({ table: m.name, id, before: wireOf(m, old), after: null });
	return out;
}
