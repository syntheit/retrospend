import { failureKind, type SqlDriver } from "./engine-db/driver";
import {
	closeQuietly,
	type OpenDeps,
	openKeyed,
	WAIT_FOR_LOCK,
} from "./engine-db/open";
import { type KeyValueStore, StoreNotReady, ValueDamaged } from "./store";

// The app's key-value store on disk: the read cache, the outbox, undo tokens,
// the error log and the push state, in one SQLCipher file whose random key is
// in the keystore. Earlier builds kept the same table in a plain file
// (expo-sqlite's kv-store); the first open moves it over and removes it.
//
// The outbox makes it the only copy of writes the server does not have yet, so
// it is not a cache: a write that did not reach the disk rejects, a file is
// deleted only when its key is gone, and a loss is reported.

export const STORE_FILE = "retrospend-store.db";
export const STORE_KEY = "retrospend.store.key";
/** The file expo-sqlite/kv-store used, in the same folder. */
export const PLAIN_FILE = "ExpoSQLiteStorage";
const LOCK_FILE = "retrospend-store-lock.db";

// `aside` stands in for the row of a key that sits on a damaged page: reading,
// writing or deleting that row fails for good, and takes the connection with
// it (see `answers`). `dropped` means the key is not there any more; a key with
// neither a value nor that mark is one whose value is lost and still wanted.
const TABLES = `
CREATE TABLE IF NOT EXISTS storage (key TEXT PRIMARY KEY NOT NULL, value TEXT);
CREATE TABLE IF NOT EXISTS aside (key TEXT PRIMARY KEY NOT NULL, value TEXT, dropped INTEGER NOT NULL);`;
const IS_ASIDE = "EXISTS (SELECT 1 FROM aside WHERE key = ?1)";
// Each statement leaves the row in `storage` alone once its key is aside.
const READ = `SELECT iif(${IS_ASIDE}, (SELECT value FROM aside WHERE key = ?1), (SELECT value FROM storage WHERE key = ?1)) AS value, (SELECT dropped FROM aside WHERE key = ?1) AS dropped`;
const WRITE = [
	"UPDATE aside SET value = ?2, dropped = 0 WHERE key = ?1",
	`INSERT INTO storage (key, value) SELECT ?1, ?2 WHERE NOT ${IS_ASIDE} ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
];
const REMOVE = [
	"UPDATE aside SET value = NULL, dropped = 1 WHERE key = ?1",
	`DELETE FROM storage WHERE key = (SELECT ?1 WHERE NOT ${IS_ASIDE})`,
];
const keysFrom = (storage: string) =>
	`SELECT key FROM ${storage} WHERE key NOT IN (SELECT key FROM aside) UNION ALL SELECT key FROM aside WHERE dropped = 0`;
const SET_ASIDE =
	"INSERT INTO aside (key, value, dropped) VALUES (?, ?, ?) ON CONFLICT (key) DO NOTHING";

// The plain file has the one table.
const PLAIN_KEYS = "SELECT key FROM storage";
const PLAIN_ONE = "SELECT value FROM storage WHERE key = ?";
const PLAIN_ALL = "SELECT key, value FROM storage WHERE value IS NOT NULL";

/** What a server answer or the next use fills again: a lost value is no value. Any other key stays listed, and reading it throws ValueDamaged. */
const REPLACEABLE = ["cache:", "ui.", "retrospend.errorLog"];

type Entry = { key: string; value: string };

// How far the move from the plain file has come, in the encrypted file's own
// user_version, so the answer is lost only together with the data.
const NOT_COPIED = 0;
const COPIED = 1;
const PLAIN_GONE = 2;

const moved = (db: SqlDriver) =>
	db.all<{ user_version: number }>("PRAGMA user_version")[0]?.user_version ??
	NOT_COPIED;

async function openStoreFile(
	deps: OpenDeps,
	onLost: () => void,
): Promise<SqlDriver | null> {
	const db = await openKeyed(deps, STORE_FILE, STORE_KEY, onLost);
	if (db === null) throw new Error("A new store file did not open");
	if (db === "no-cipher") return null;
	db.exec(TABLES);
	return db;
}

/** Runs `work` on the old plain store, or answers null when there is none. */
function withPlain<T>(deps: OpenDeps, work: (plain: SqlDriver) => T): T | null {
	const plain = deps.openFile(PLAIN_FILE);
	try {
		const table = plain.all(
			"SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'storage'",
		);
		return table.length > 0 ? work(plain) : null;
	} finally {
		closeQuietly(plain);
	}
}

/** Every entry of the old store. When one is damaged the others are read one by one, so it costs only itself. */
function readPlain(plain: SqlDriver, onLost: () => void): Entry[] {
	const unlessDamaged = <T>(read: () => T): T | null => {
		try {
			return read();
		} catch (error) {
			if (failureKind(error) !== "corrupt") throw error;
			return null;
		}
	};
	return (
		unlessDamaged(() => plain.all<Entry>(PLAIN_ALL)) ??
		plain.all<Entry>(PLAIN_KEYS).flatMap(({ key }) => {
			const row = unlessDamaged(() => plain.all<Entry>(PLAIN_ONE, [key]));
			if (row === null) onLost();
			return row?.[0] ? [{ key, value: row[0].value }] : [];
		})
	);
}

/**
 * Copies every entry in one transaction, with the process that did it. From
 * here the plain file is read again only if the encrypted one is lost: what
 * the app deletes from the store must not come back from it.
 */
function copyPlain(deps: OpenDeps, db: SqlDriver, host: StoreHost): void {
	const old =
		withPlain(deps, (plain) => readPlain(plain, () => host.report("key"))) ??
		[];
	db.transaction(() => {
		db.runMany(
			"INSERT INTO storage (key, value) VALUES (?, ?)",
			old.map(({ key, value }) => [key, value]),
		);
		db.exec(`PRAGMA application_id = ${host.process}`);
		db.exec(`PRAGMA user_version = ${COPIED}`);
	});
}

/**
 * Whether this process made the copy. Android answers a key from memory even
 * when it could not write it to disk (expo-secure-store ignores that failure),
 * so only a key read in a later process proves the encrypted file can be
 * opened again. Until then the plain file stays.
 */
const copiedHere = (db: SqlDriver, host: StoreHost) =>
	db.all<{ application_id: number }>("PRAGMA application_id")[0]
		?.application_id === host.process;

/**
 * Overwrites the plain rows, then deletes the file with its journal files.
 * False when the file is still there: the next start tries again.
 */
function removePlain(deps: OpenDeps): boolean {
	try {
		withPlain(deps, (plain) => {
			// A journal on disk would write the rows out once more.
			plain.exec("PRAGMA journal_mode = MEMORY");
			plain.exec("PRAGMA secure_delete = ON");
			plain.exec("DELETE FROM storage");
		});
	} catch (error) {
		deps.log("the old plain store was not emptied", failureKind(error));
	}
	return deps.deleteFile(PLAIN_FILE);
}

/** `key`: the store or an entry of the plain file was lost. `value`: a saved value sits on a damaged page. */
export type StoreLoss = "key" | "value";

export interface StoreHost {
	/** Only a development build may keep the store in a plain file when it has no cipher. */
	allowPlain: boolean;
	/** Names this run of the app's process, the same for every JS context in it: a whole number of 31 bits. */
	process: number;
	/** Hears that something is gone for good. */
	report(loss: StoreLoss): void;
}

/**
 * Opens the store, moving the plain one into it first. One JS context at a
 * time: two that both found no key would each make one, and the file written
 * under the key that lost could never be read again. The keystore has no lock
 * to offer, so an empty database is it: SQLite holds the lock for the
 * connection and drops it when the connection closes or the app dies.
 *
 * A build without SQLCipher gets the plain file only where `allowPlain` says
 * so (development). Anywhere else it throws and leaves the plain file alone.
 *
 * When the key is gone at a start that still finds the plain file, the entries
 * are copied from it once more: they are as old as the first copy, a write the
 * server has since taken is sent again under its own key, and the loss of what
 * came after is reported.
 */
export async function openDeviceStore(
	deps: OpenDeps,
	host: StoreHost,
): Promise<SqlDriver> {
	const lock = deps.openFile(LOCK_FILE);
	try {
		lock.exec(WAIT_FOR_LOCK);
		lock.exec("BEGIN IMMEDIATE");
		const db = await openStoreFile(deps, () => host.report("key"));
		if (db === null) {
			if (!host.allowPlain) throw new Error("This build has no cipher");
			const plain = deps.openFile(PLAIN_FILE);
			plain.exec(TABLES);
			return plain;
		}
		try {
			if (moved(db) === NOT_COPIED) copyPlain(deps, db, host);
			if (moved(db) === COPIED && !copiedHere(db, host) && removePlain(deps))
				db.exec(`PRAGMA user_version = ${PLAIN_GONE}`);
			return db;
		} catch (error) {
			closeQuietly(db);
			throw error;
		}
	} finally {
		closeQuietly(lock);
	}
}

/** Small per-person choices that screens read while they draw. */
export interface ScreenChoices {
	/** These three throw StoreNotReady until the store has been opened, which the session does before any screen. */
	get(name: string): string | null;
	set(name: string, value: string): void;
	delete(name: string): void;
	/** Sign-out: none of them outlives the account that made them. */
	clear(): Promise<void>;
}

const CHOICES = "ui.";

export interface DeviceStore {
	store: KeyValueStore;
	choices: ScreenChoices;
}

const ANY_READ = "SELECT count(*) FROM sqlite_master";
/** Shorter than this, a value fits in its own page whatever its characters are. */
const ONE_PAGE = 1000;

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

type Row = { value: string | null; dropped: number | null };
type Op<T> = (db: SqlDriver) => Promise<T>;

export function createDeviceStore(
	deps: OpenDeps,
	host: StoreHost,
): DeviceStore {
	const lost = new Set<StoreLoss>();
	let opened: SqlDriver | null = null;
	let opening: Promise<SqlDriver> | null = null;

	/** A new connection. A loss is reported once the store is open again, so the report can be written to it. */
	async function connect(): Promise<SqlDriver> {
		let db: SqlDriver;
		try {
			db = await openDeviceStore(deps, {
				...host,
				report: (loss) => lost.add(loss),
			});
		} catch (error) {
			deps.log("the store is not ready", failureKind(error));
			throw new StoreNotReady("The store cannot be opened right now");
		}
		for (const loss of lost) host.report(loss);
		lost.clear();
		return db;
	}
	const ready = async () => {
		if (opened) return opened;
		opening ??= connect()
			.then((db) => {
				opened = db;
				return db;
			})
			// A failed open is not kept: the next call tries again.
			.finally(() => {
				opening = null;
			});
		return opening;
	};
	/** Gives up a connection that no longer answers; the next call opens another. */
	const drop = (db: SqlDriver) => {
		if (db !== opened) return;
		opened = null;
		closeQuietly(db);
	};

	/** `op` on a connection nobody else uses, or null when it met a damaged page. */
	async function alone<T>(op: Op<T>): Promise<{ value: T } | null> {
		const db = await connect();
		try {
			return { value: await op(db) };
		} catch (error) {
			if (answers(db)) throw error;
			return null;
		} finally {
			closeQuietly(db);
		}
	}

	// One repair at a time.
	let repairs: Promise<unknown> = Promise.resolve();
	/**
	 * Runs `op` on the shared connection. When that connection has died, `op`
	 * may be the one that hit the damage or only a neighbor of it, so it is
	 * tried again alone, and `onDamage` answers when it fails there too.
	 */
	async function run<T>(op: Op<T>, onDamage: () => Promise<T>): Promise<T> {
		const db = await ready();
		try {
			return await op(db);
		} catch (error) {
			if (db === opened && answers(db)) throw error;
			drop(db);
			const repair = repairs.then(async () => {
				const again = (await alone(op)) ?? { value: await onDamage() };
				// Screens read the shared connection without waiting: have it open again.
				await ready().catch(() => undefined);
				return again.value;
			});
			repairs = repair.catch(() => undefined);
			return repair;
		}
	}

	/** Moves a key off its damaged row, with its value if a scan of the table still finds it. */
	async function setAside(key: string): Promise<void> {
		const listed = await alone((db) =>
			db.allAsync("SELECT 1 FROM storage WHERE key = ?", [key]),
		);
		// Not there: it was being added, next to a damaged row.
		const absent = listed?.value.length === 0;
		// The damage may be in the index only.
		const found = absent
			? null
			: await alone((db) =>
					readRow(
						db,
						"SELECT value FROM storage NOT INDEXED WHERE key = ?",
						key,
					),
				);
		const value = found?.value?.value ?? null;
		const gone = absent || (found !== null && !found.value);
		const dropped =
			value === null && (gone || REPLACEABLE.some((p) => key.startsWith(p)));
		await alone((db) => db.runAsync(SET_ASIDE, [key, value, dropped ? 1 : 0]));
		if (value === null && !gone) host.report("value");
	}
	const onKey = <T>(key: string, op: Op<T>): Promise<T> =>
		run(op, async () => {
			await setAside(key);
			const done = await alone(op);
			if (!done) throw new ValueDamaged("The value cannot be read or replaced");
			return done.value;
		});

	/**
	 * A value and its row's `dropped`. When the last page of a long value is
	 * the damaged one, SQLCipher hands the value over without its end and with
	 * no error; only the next statement fails.
	 */
	async function readRow(db: SqlDriver, sql: string, key: string) {
		const row = (await db.allAsync<Row>(sql, [key]))[0];
		if ((row?.value?.length ?? 0) > ONE_PAGE) await db.allAsync(ANY_READ);
		return row;
	}

	const valueIn = (row?: Row) => {
		if (row?.value == null && row?.dropped === 0)
			throw new ValueDamaged("The saved value cannot be read");
		return row?.value ?? null;
	};
	const change = (key: string, statements: string[], value?: string) =>
		onKey(key, async (db) => {
			for (const sql of statements)
				await db.runAsync(sql, value === undefined ? [key] : [key, value]);
		});
	const list = (storage: string) => (db: SqlDriver) =>
		db.allAsync<Entry>(keysFrom(storage));

	const store: KeyValueStore = {
		get: (key) =>
			onKey(key, async (db) => valueIn(await readRow(db, READ, key))),
		set: (key, value) => change(key, WRITE, value),
		delete: (key) => change(key, REMOVE),
		keys: async (prefix) => {
			// Keys come from the index; the table itself still names them when that is damaged.
			const rows = await run(list("storage"), async () => {
				const scan = await alone(list("storage NOT INDEXED"));
				if (!scan) throw new ValueDamaged("The keys cannot be read");
				return scan.value;
			});
			return rows
				.map(({ key }) => key)
				.filter((key) => key.startsWith(prefix))
				.sort();
		},
	};

	/** The same for a screen, which cannot wait: a dead connection is replaced, and a damaged key set aside, for its next read. */
	function now<T>(key: string, op: (db: SqlDriver) => T): T {
		if (!opened) throw new StoreNotReady("The store is not open yet");
		const db = opened;
		try {
			return op(db);
		} catch (error) {
			if (!answers(db)) {
				drop(db);
				store.get(key).catch(() => undefined);
			}
			throw error;
		}
	}
	const changeNow = (name: string, statements: string[], value?: string) =>
		now(CHOICES + name, (db) => {
			const key = CHOICES + name;
			for (const sql of statements)
				db.run(sql, value === undefined ? [key] : [key, value]);
		});
	return {
		store,
		choices: {
			get: (name) =>
				now(CHOICES + name, (db) =>
					valueIn(db.all<Row>(READ, [CHOICES + name])[0]),
				),
			set: (name, value) => changeNow(name, WRITE, value),
			delete: (name) => changeNow(name, REMOVE),
			clear: async () => {
				for (const key of await store.keys(CHOICES)) await store.delete(key);
			},
		},
	};
}
