import { failureKind, isDamage, type SqlDriver } from "./engine-db/driver";
import { closeQuietly } from "./engine-db/open";
import {
	AccountGone,
	type KeyValueStore,
	StoreNotReady,
	ValueDamaged,
} from "./store";

// One SQLite file as a key-value store. Which file, under which key, and what
// becomes of a damaged one is its owner's (device-store.ts).

type Entry = { key: string; value: string };

const TABLE =
	"CREATE TABLE IF NOT EXISTS storage (key TEXT PRIMARY KEY NOT NULL, value TEXT)";
const READ = "SELECT value FROM storage WHERE key = ?";
const WRITE =
	"INSERT INTO storage (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value";
const REMOVE = "DELETE FROM storage WHERE key = ?";
const KEYS = "SELECT key FROM storage";
const UNDER =
	"SELECT key, value FROM storage WHERE key >= ? AND key < ? ORDER BY key";
/** Sorts after everything that starts with the prefix it is put behind. */
const LAST = "\u{10ffff}";
// One statement each, so nothing another context writes comes in between.
const PUT_NEW =
	"INSERT INTO storage (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING RETURNING key";
const PUT_OVER =
	"UPDATE storage SET value = ?3 WHERE key = ?1 AND value = ?2 RETURNING key";
const ANY_READ = "SELECT count(*) FROM sqlite_master";

/**
 * When the last page of a long value is the damaged one, SQLCipher hands it
 * over without its end and with no error; only the next statement fails. A
 * value this short fits in its own page.
 */
const mayBeCut = (value: string | null) => (value?.length ?? 0) > 1000;

/** Rows as they are copied from one file to another; null: it is there and cannot be read. */
export type Row = readonly [key: string, value: string | null];

/** Puts the table in a file, with these rows. */
export function fill(db: SqlDriver, rows: readonly Row[]): void {
	db.exec(TABLE);
	db.runMany(
		WRITE,
		rows.map((row) => [...row]),
	);
}

/** Every row of a file no store holds open, read one by one, so a damaged one costs only itself. Throws when not even the keys can be read. */
export function readRows(open: () => SqlDriver): Row[] {
	let db = open();
	try {
		const table = db.all(
			"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'storage'",
		);
		if (table.length === 0) return [];
		return db.all<Entry>(KEYS).map(({ key }): Row => {
			try {
				return [key, db.all<Entry>(READ, [key])[0]?.value ?? ""];
			} catch (error) {
				if (!isDamage(error)) throw error;
				closeQuietly(db);
				db = open();
				return [key, null];
			}
		});
	} finally {
		closeQuietly(db);
	}
}

/**
 * Whether the connection still answers. SQLCipher ends one for good at the
 * first page it cannot decrypt: every later statement fails, on healthy rows
 * too. The first error itself does not say so (a write over a damaged row is
 * a plain "logic error"), so the connection is asked.
 */
function answers(db: SqlDriver): boolean {
	try {
		db.all(ANY_READ);
		return true;
	} catch {
		return false;
	}
}

type Op<T> = (db: SqlDriver) => Promise<T>;

/**
 * Runs `work` in one transaction. The file's queue runs nothing beside it.
 * IMMEDIATE, as `work` may read before it writes: another connection then waits
 * here for its turn. After a plain BEGIN both could read, and the second one's
 * write would fail at once, without the wait of busy_timeout.
 */
async function inTransaction(db: SqlDriver, work: () => Promise<void>) {
	await db.runAsync("BEGIN IMMEDIATE");
	try {
		await work();
		await db.runAsync("COMMIT");
	} catch (error) {
		// It fails only when SQLite has rolled back by itself, or the connection is dead.
		await db.runAsync("ROLLBACK").catch(() => undefined);
		throw error;
	}
}

export interface KvFile extends KeyValueStore {
	/** Resolves once the file is open, and rejects with StoreNotReady while it cannot be. */
	ready(): Promise<void>;
	/**
	 * Ends it for good: what was asked before finishes, everything after rejects
	 * with AccountGone. `may` is asked last, with the store as it is then; when it
	 * says no the file stays open, and nothing was written in between. Answers
	 * whether it ended.
	 */
	close(may?: (store: KeyValueStore) => Promise<boolean>): Promise<boolean>;
}

/**
 * The file `open` gives, opened at the first call and again when a call kills
 * its connection. Calls run one at a time, so nothing runs beside a reopen;
 * one whose connection died is tried once more on a new one. When that dies
 * too, the file is asked whether it is damaged. Only then is a file that can be
 * filled again started over (`restart`), or does the call reject with
 * ValueDamaged; anything else is not ready, and another time it may be.
 */
export function createKvFile(
	open: () => Promise<SqlDriver>,
	hooks: {
		log(what: string, code?: string): void;
		restart?(): void;
		onDamaged?(): void;
	},
): KvFile {
	let db: SqlDriver | null = null;
	let ended = false;
	let last: Promise<unknown> = Promise.resolve();
	const shut = () => {
		if (db) closeQuietly(db);
		db = null;
	};
	const notReady = (cause: unknown) => {
		hooks.log("the store is not ready", failureKind(cause));
		return new StoreNotReady("The store cannot be opened right now", { cause });
	};

	async function attempt<T>(op: Op<T>): Promise<{ value: T } | null> {
		if (ended) throw new AccountGone();
		db ??= await open().catch((error) => {
			throw error instanceof AccountGone ? error : notReady(error);
		});
		try {
			return { value: await op(db) };
		} catch (error) {
			if (answers(db)) throw error;
			shut();
			return null;
		}
	}
	const twice = async <T>(op: Op<T>) => (await attempt(op)) ?? attempt(op);

	/** Reads every page, on a connection of its own. */
	async function proveDamage(): Promise<void> {
		let verdict: unknown;
		try {
			db = await open();
			const [row] = db.all<Record<string, unknown>>("PRAGMA quick_check");
			verdict = Object.values(row ?? {})[0];
		} catch (error) {
			if (!isDamage(error)) throw notReady(error);
		} finally {
			shut();
		}
		if (verdict === "ok") throw notReady(new Error("The file is whole"));
	}

	/** Runs `op` now. `at` answers the key it was at, for the one that turns out damaged. */
	async function now<T>(op: Op<T>, at: () => string | null): Promise<T> {
		let done = await twice(op);
		if (!done) {
			await proveDamage();
			hooks.restart?.();
			if (hooks.restart) done = await twice(op);
		}
		if (done) return done.value;
		hooks.onDamaged?.();
		throw new ValueDamaged(at());
	}
	/** Runs `step` after everything that was asked before it. */
	function inLine<T>(step: () => Promise<T>): Promise<T> {
		const next = last.then(step);
		last = next.catch(() => undefined);
		return next;
	}

	return {
		...storeOver((op, at) => inLine(() => now(op, at))),
		ready: () =>
			inLine(() =>
				now(
					async () => undefined,
					() => null,
				),
			),
		close: (may) =>
			inLine(async () => {
				if (!ended && may && !(await may(storeOver(now)))) return false;
				ended = true;
				shut();
				return true;
			}),
	};
}

/** The key-value calls over whatever runs them on the file. */
function storeOver(
	run: <T>(op: Op<T>, at: () => string | null) => Promise<T>,
): KeyValueStore {
	const get = (key: string) =>
		run(
			async (file) => {
				const rows = await file.allAsync<Entry>(READ, [key]);
				const value = rows[0]?.value ?? null;
				if (mayBeCut(value)) await file.allAsync(ANY_READ);
				return value;
			},
			() => key,
		);
	const keys = async (prefix: string) =>
		(
			await run(
				(file) => file.allAsync<Entry>(KEYS),
				() => null,
			)
		)
			.map(({ key }) => key)
			.filter((key) => key.startsWith(prefix))
			.sort();
	/** Writes them all in one transaction, when `may` says yes in it. */
	async function write(
		changes: readonly [string, string | null][],
		may: Op<boolean> = async () => true,
	): Promise<boolean> {
		let at: string | null = null;
		let done = false;
		await run(
			(file) =>
				inTransaction(file, async () => {
					done = await may(file);
					if (!done) return;
					for (const [key, value] of changes) {
						at = key;
						if (value === null) await file.runAsync(REMOVE, [key]);
						else await file.runAsync(WRITE, [key, value]);
					}
					at = null;
				}),
			() => at,
		);
		return done;
	}
	async function commit(entries: Iterable<[string, string | null]>) {
		const changes = [...entries];
		if (changes.length > 0) await write(changes);
	}
	return {
		get,
		keys,
		commit,
		commitInTurn: (entries, turnKey, turn) =>
			write([...entries, [turnKey, String(turn)]], async (file) => {
				const [kept] = await file.allAsync<Entry>(READ, [turnKey]);
				return Number(kept?.value ?? 0) <= turn;
			}),
		set: (key, value) => commit([[key, value]]),
		delete: (key) => commit([[key, null]]),
		swap: (key, from, to) =>
			run(
				async (file) => {
					const done =
						from === null
							? await file.allAsync(PUT_NEW, [key, to])
							: await file.allAsync(PUT_OVER, [key, from, to]);
					if (done.length > 0) return true;
					// A damaged value is not "another value": reading it says so.
					await file.allAsync(READ, [key]);
					await file.allAsync(ANY_READ);
					return false;
				},
				() => key,
			),
		async entries(prefix) {
			try {
				return await run(
					async (file) => {
						const rows = await file.allAsync<Entry>(UNDER, [
							prefix,
							prefix + LAST,
						]);
						await file.allAsync(ANY_READ);
						return rows.map(({ key, value }): [string, string] => [key, value]);
					},
					() => null,
				);
			} catch (error) {
				if (!(error instanceof ValueDamaged)) throw error;
				// One by one, so the error names the damaged one.
				for (const key of await keys(prefix)) await get(key);
				throw error;
			}
		},
	};
}
