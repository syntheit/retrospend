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

/** A snapshot to keep the writes since, or to undo them. */
export interface DeviceTx {
	commit(): void;
	/** Puts the tables back as `begin` found them. */
	rollback(): void;
}

export interface DeviceDb {
	/** The Prisma-shaped client the services get. */
	readonly client: Record<string, unknown>;
	/** Puts rows in as they are: no trigger, no check, no default. A held row with the same key is replaced. */
	load(rows: Iterable<FullRow>): void;
	/** Takes rows out as they are, for a record that was deleted elsewhere. */
	unload(rows: Iterable<Pick<FullRow, "table" | "id">>): void;
	begin(): DeviceTx;
	/** Each row that differs from what `begin` found, whoever changed it: a write, a cascade or a trigger. */
	changesSince(tx: DeviceTx): RowChange[];
}

/**
 * The least time a transaction gets. The server's own limits (5 and 15 s) are
 * for a pool that others wait for; a slow phone alone may need longer, and this
 * only has to end one that would never.
 */
export const LEAST_TIMEOUT_MS = 30_000;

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

	/** Runs `work` on a view of its own and publishes it, unless it fails or takes too long. */
	const transact = async (
		work: (tx: unknown) => Promise<unknown>,
		timeout: number,
	): Promise<unknown> => {
		const before = { ...tables };
		const view = new View({ ...tables });
		let ended = false;
		const usable = () => {
			// Work that outlived its transaction writes to nothing and is told so.
			if (ended) throw known("P2028", "The transaction has already ended", {});
			return view;
		};
		const tx = clientOver({ view: usable, write: (run) => run(usable()) });
		tx.$transaction = () => {
			throw new Unsupported(
				"a transaction inside a transaction: pass the open one on",
			);
		};
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<never>((_resolve, reject) => {
			timer = setTimeout(
				() =>
					reject(
						known("P2028", `A transaction took more than ${timeout} ms`, {}),
					),
				timeout,
			);
		});
		open += 1;
		try {
			const out = await Promise.race([work(tx), late]);
			publish(view, before);
			return out;
		} finally {
			ended = true;
			open -= 1;
			clearTimeout(timer);
		}
	};

	/**
	 * Interactive transactions take turns, so two never write over each other.
	 * One that throws or runs out of time lets the next one go. A service that
	 * waits for this client inside a transaction waits for itself, and fails
	 * when that transaction's time is up; it must use the client it was given.
	 */
	let last: Promise<unknown> = Promise.resolve();
	client.$transaction = (work: unknown, options?: { timeout?: number }) => {
		if (typeof work !== "function")
			return Promise.reject(new Unsupported("$transaction([...])"));
		const timeout = Math.max(options?.timeout ?? 0, LEAST_TIMEOUT_MS);
		const mine = last.then(() =>
			transact(work as (tx: unknown) => Promise<unknown>, timeout),
		);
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
			const tx: DeviceTx = {
				commit() {
					assertIdle("commit");
					snapshots.length = indexOf(tx);
				},
				rollback() {
					assertIdle("roll back");
					const at = indexOf(tx);
					Object.assign(tables, snapshots[at]?.tables);
					snapshots.length = at;
				},
			};
			snapshots.push({ tx, tables: { ...tables } });
			return tx;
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
