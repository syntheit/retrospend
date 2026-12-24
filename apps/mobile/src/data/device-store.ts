import { failureKind, type SqlDriver } from "./engine-db/driver";
import {
	closeQuietly,
	holdsCiphertext,
	type OpenDeps,
	openKeyed,
	WAIT_FOR_LOCK,
} from "./engine-db/open";
import { readKey } from "./engine-db/secrets";
import {
	FIRST_RUN_KEY,
	type KeyValueStore,
	StoreNotReady,
	ValueDamaged,
	WIPED,
} from "./store";

// The app's key-value store on disk: two SQLCipher files behind one interface,
// each with a random key in the keystore. `durable` holds the only copy of
// writes the server does not have yet: it is deleted only when its key is gone,
// and a write that did not reach the disk rejects. `cache` holds what the
// server or a tap fills again: when it is damaged it is deleted and starts
// empty. Earlier builds kept everything in one plain file (expo-sqlite's
// kv-store); the first open moves it over, and a later start removes it.

export const DURABLE_FILE = "retrospend-store.db";
export const DURABLE_KEY = "retrospend.store.key";
export const CACHE_FILE = "retrospend-cache.db";
const CACHE_KEY = "retrospend.cache.key";
/** The file expo-sqlite/kv-store used, in the same folder. */
export const PLAIN_FILE = "ExpoSQLiteStorage";
const LOCK_FILE = "retrospend-store-lock.db";

const CHOICES = "ui.";

/** Where every key lives, by how it starts. One that is not here is durable. */
export const FILE_OF: Readonly<Record<string, "cache" | "durable">> = {
	"cache:": "cache",
	// A protected account's confirmed rows; its actions are durable.
	"protectedRows:": "cache",
	"protected:": "durable",
	[CHOICES]: "cache",
	"retrospend.errorLog": "cache",
	"outbox:": "durable",
	"outboxSeq:": "durable",
	"acked:": "durable",
	"undoGen:": "durable",
	"app:leaving": "durable",
	"discarded:": "durable",
	"push.": "durable",
	"poster.enabled": "durable",
	[FIRST_RUN_KEY]: "durable",
};
const inCache = (key: string) =>
	Object.keys(FILE_OF).some((p) => FILE_OF[p] === "cache" && key.startsWith(p));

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

type Entry = { key: string; value: string };

// How far the move from the plain file has come, in the durable file's own
// user_version, so the answer is lost only together with the data. A plain
// file says PLAIN, as kv-store made it.
const PLAIN = 1;
const COPIED = 2;
const PLAIN_GONE = 3;
// The lock file's, while everything here is to be wiped. It has no key, so it
// can be written and read when the keystore or the other files cannot.
const WIPING = 1;

const version = (db: SqlDriver) =>
	db.all<{ user_version: number }>("PRAGMA user_version")[0]?.user_version;

/** `key`: the durable file or an entry of the plain one was lost. `value`: a durable value sits on a damaged page. */
export type StoreLoss = "key" | "value";

export interface StoreHost {
	/** Only a development build may keep the store in plain files when it has no cipher. */
	allowPlain: boolean;
	/** Names this run of the app's process, the same for every JS context in it: a whole number of 31 bits. */
	process: number;
	/** Hears that something is gone for good. */
	report(loss: StoreLoss): void;
}

/** Opens one of the two files. A build with no cipher gets `plain` in development and an error anywhere else. */
async function openFile(
	deps: OpenDeps,
	host: StoreHost,
	file: string,
	keyName: string,
	plain: string,
	onKeyGone?: () => void,
): Promise<SqlDriver> {
	let db = await openKeyed(deps, file, keyName, onKeyGone);
	if (db === null) throw new Error("A new file did not open");
	if (db === "no-cipher") {
		if (!host.allowPlain) throw new Error("This build has no cipher");
		db = deps.openFile(plain);
		db.exec(`PRAGMA user_version = ${PLAIN}`);
	}
	db.exec(TABLE);
	return db;
}

const openCache = (deps: OpenDeps, host: StoreHost) =>
	openFile(deps, host, CACHE_FILE, CACHE_KEY, CACHE_FILE);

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

/** Every entry of the old store, read one by one, so a damaged one costs only itself. */
function readPlain(plain: SqlDriver, onLost: () => void): Entry[] {
	return plain.all<Entry>(KEYS).flatMap(({ key }) => {
		try {
			const value = plain.all<Entry>(READ, [key])[0]?.value;
			return value == null ? [] : [{ key, value }];
		} catch (error) {
			if (failureKind(error) !== "corrupt") throw error;
			onLost();
			return [];
		}
	});
}

/**
 * Copies every entry to its file, the durable ones in one transaction with the
 * process that did it. From here the plain file is read again only if the
 * durable one is lost: what the app deletes must not come back from it.
 */
async function copyPlain(deps: OpenDeps, db: SqlDriver, host: StoreHost) {
	const old =
		withPlain(deps, (plain) => readPlain(plain, () => host.report("key"))) ??
		[];
	const copy = (to: SqlDriver, cached: boolean) =>
		to.runMany(
			"INSERT INTO storage (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING",
			old
				.filter(({ key }) => inCache(key) === cached)
				.map(({ key, value }) => [key, value]),
		);
	try {
		const cache = await openCache(deps, host);
		try {
			cache.transaction(() => copy(cache, true));
		} finally {
			closeQuietly(cache);
		}
	} catch (error) {
		deps.log("the cache was not copied", failureKind(error));
	}
	db.transaction(() => {
		copy(db, false);
		db.exec(`PRAGMA application_id = ${host.process}`);
		db.exec(`PRAGMA user_version = ${COPIED}`);
	});
}

/**
 * Whether this process made the copy. Android answers a key from memory even
 * when it could not write it to disk (expo-secure-store ignores that failure),
 * so only a key read in a later process proves the durable file can be opened
 * again. Until then the plain file stays.
 */
const copiedHere = (db: SqlDriver, host: StoreHost) =>
	db.all<{ application_id: number }>("PRAGMA application_id")[0]
		?.application_id === host.process;

/** Overwrites the plain rows, then deletes the file with its journal files. False when it is still there. */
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

/** Removes the plain file if the copy still waits for that. When it cannot, the next start tries again. */
function finishMove(deps: OpenDeps, db: SqlDriver): void {
	if (version(db) === COPIED && removePlain(deps))
		db.exec(`PRAGMA user_version = ${PLAIN_GONE}`);
}

/** Deletes both files, their keys and the plain file. Every step runs whatever the others did; throws when something is left. */
async function erase(deps: OpenDeps): Promise<void> {
	// First: a new file would be filled from it.
	const plainGone = removePlain(deps);
	const files = [DURABLE_FILE, CACHE_FILE];
	for (const file of files) deps.deleteFile(file);
	const keys = await Promise.allSettled(
		[DURABLE_KEY, CACHE_KEY].map((name) => deps.secrets.delete(name)),
	);
	if (
		!plainGone ||
		keys.some((key) => key.status === "rejected") ||
		files.some((file) => holdsCiphertext(deps, file))
	)
		throw new Error("The store was not wiped");
}

/** Notes that everything here is to be wiped, in a new lock file. */
function noteWipe(deps: OpenDeps): void {
	deps.deleteFile(LOCK_FILE);
	const lock = deps.openFile(LOCK_FILE);
	try {
		lock.exec(`PRAGMA user_version = ${WIPING}`);
	} finally {
		closeQuietly(lock);
	}
}

/**
 * The lock file, made again when it does not read as a database: garbage in it
 * must not shut a healthy store. A wipe it still names is noted again; one it
 * can no longer name is not guessed.
 */
function openLock(deps: OpenDeps): SqlDriver {
	for (let again = false; ; again = true) {
		const lock = deps.openFile(LOCK_FILE);
		let wiping = false;
		try {
			lock.exec(WAIT_FOR_LOCK);
			// The first page names it, also when the rest of the file is garbage.
			wiping = version(lock) === WIPING;
			lock.all(ANY_READ);
			return lock;
		} catch (error) {
			closeQuietly(lock);
			if (again || !["notadb", "corrupt"].includes(failureKind(error)))
				throw error;
			if (wiping) noteWipe(deps);
			else deps.deleteFile(LOCK_FILE);
		}
	}
}

/**
 * Opens the durable file. The first start makes both files and moves the plain
 * one into them, one JS context at a time: two that both found no key would
 * each make one, and the file written under the key that lost could never be
 * read again. The keystore has no lock to offer, so an empty database is it:
 * SQLite drops the lock when its connection closes or the app dies.
 *
 * When the key is gone at a start that still finds the plain file, the entries
 * are copied from it once more: they are as old as the first copy, a write the
 * server has since taken is sent again under its own key, and the loss of what
 * came after is reported.
 *
 * A wipe that was asked for is done here, before anything is read: until it is
 * complete nothing opens.
 */
export async function openDurable(
	deps: OpenDeps,
	host: StoreHost,
): Promise<SqlDriver> {
	const open = () =>
		openFile(deps, host, DURABLE_FILE, DURABLE_KEY, PLAIN_FILE, () =>
			host.report("key"),
		);
	const lock = openLock(deps);
	try {
		if (
			version(lock) !== WIPING &&
			(await readKey(deps.secrets, DURABLE_KEY)) !== null
		) {
			const db = await open();
			if (version(db) === PLAIN_GONE) return db;
			closeQuietly(db);
		}
		lock.exec("BEGIN IMMEDIATE");
		const wiping = version(lock) === WIPING;
		if (wiping) await erase(deps);
		const db = await open();
		try {
			if (version(db) === 0) await copyPlain(deps, db, host);
			else if (!copiedHere(db, host)) finishMove(deps, db);
			if (wiping) {
				db.run(WRITE, [FIRST_RUN_KEY, WIPED]);
				lock.exec("PRAGMA user_version = 0");
				lock.exec("COMMIT");
			}
			return db;
		} catch (error) {
			closeQuietly(db);
			throw error;
		}
	} finally {
		closeQuietly(lock);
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

/** Runs `work` in one transaction. The file's queue runs nothing beside it. */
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

/**
 * One file's calls, one at a time, so nothing runs beside a reopen. A call
 * whose connection died is tried once more on a new one, after `onDead`; when
 * that dies too, the damage is where this call reads or writes.
 */
function createQueue(
	deps: OpenDeps,
	open: () => Promise<SqlDriver>,
	onDead?: () => void,
) {
	let db: SqlDriver | null = null;
	let last: Promise<unknown> = Promise.resolve();
	async function attempt<T>(op: Op<T>): Promise<{ value: T } | null> {
		db ??= await open().catch((error) => {
			deps.log("the store is not ready", failureKind(error));
			throw new StoreNotReady("The store cannot be opened right now", {
				cause: error,
			});
		});
		try {
			return { value: await op(db) };
		} catch (error) {
			if (answers(db)) throw error;
			closeQuietly(db);
			db = null;
			onDead?.();
			return null;
		}
	}
	const queued = <T>(work: () => Promise<T>): Promise<T> => {
		const next = last.then(work);
		last = next.catch(() => undefined);
		return next;
	};
	const run = <T>(op: Op<T>): Promise<T> =>
		queued(async () => {
			const done = (await attempt(op)) ?? (await attempt(op));
			if (!done) throw new ValueDamaged(null);
			return done.value;
		});
	/** Runs `work` in its turn with no connection open. */
	const closed = (work: () => Promise<void>): Promise<void> =>
		queued(async () => {
			if (db) closeQuietly(db);
			db = null;
			await work();
		});
	return { run, closed };
}

export interface DeviceStore {
	/** A prefix given to `keys` names keys of one file (FILE_OF). */
	store: KeyValueStore;
	/**
	 * Small per-person choices that screens read while they draw, so they are
	 * kept in memory too. All but `clear` throw StoreNotReady until something
	 * was read from the cache, which the session does before any screen.
	 */
	choices: {
		get(name: string): string | null;
		/** Null takes it out. */
		set(name: string, value: string | null): void;
		/** Sign-out: none of them outlives the account that made them. */
		clear(): Promise<void>;
	};
	/** Sign-out: what the plain file still holds is the person's who left, and is never copied again. */
	forgetPlain(): Promise<void>;
	/**
	 * Deletes both files and their keys, whatever state they are in, and starts
	 * empty. Every account's unsent changes go: only a sign-out may ask, by the
	 * rule in auth/sign-out.ts. When it rejects something is left, and nothing
	 * opens before a later try has finished it.
	 */
	wipe(): Promise<void>;
}

export function createDeviceStore(
	deps: OpenDeps,
	host: StoreHost,
): DeviceStore {
	const { run: durable, closed } = createQueue(deps, () =>
		openDurable(deps, host),
	);
	const { run: cache, closed: cacheClosed } = createQueue(
		deps,
		async () => {
			// The first start makes both files there, and fills this one.
			await durable(async () => undefined);
			return openCache(deps, host);
		},
		() => deps.deleteFile(CACHE_FILE),
	);

	let chosen: Map<string, string> | null = null;
	let reported = false;
	/** `at` answers the key `op` was at, for the one that turns out damaged. */
	async function run<T>(
		key: string,
		op: Op<T>,
		at: () => string | null = () => key,
	): Promise<T> {
		if (inCache(key)) {
			if (!chosen) {
				const rows = await cache((db) =>
					db.allAsync<Entry>(
						"SELECT key, value FROM storage WHERE key >= ? AND key < ?",
						[CHOICES, "ui/"],
					),
				);
				chosen ??= new Map(rows.map((row) => [row.key, row.value]));
			}
			return cache(op);
		}
		try {
			return await durable(op);
		} catch (error) {
			if (!(error instanceof ValueDamaged)) throw error;
			// Once a run: every later call on the key says the same.
			if (!reported) host.report("value");
			reported = true;
			throw new ValueDamaged(at());
		}
	}

	async function commit(entries: Iterable<[string, string | null]>) {
		const changes = [...entries];
		const first = changes[0]?.[0];
		if (first === undefined) return;
		if (changes.some(([key]) => inCache(key) !== inCache(first)))
			throw new Error("One commit writes one file");
		let at: string | null = null;
		await run(
			first,
			(db) =>
				inTransaction(db, async () => {
					for (const [key, value] of changes) {
						at = key;
						if (value === null) await db.runAsync(REMOVE, [key]);
						else await db.runAsync(WRITE, [key, value]);
					}
					at = null;
				}),
			() => at,
		);
	}

	const store: KeyValueStore = {
		get: (key) =>
			run(key, async (db) => {
				const value = (await db.allAsync<Entry>(READ, [key]))[0]?.value ?? null;
				// When the last page of a long value is the damaged one, SQLCipher
				// hands it over without its end and with no error; only the next
				// statement fails. A value this short fits in its own page.
				if (value && value.length > 1000) await db.allAsync(ANY_READ);
				return value;
			}),
		set: (key, value) => commit([[key, value]]),
		delete: (key) => commit([[key, null]]),
		commit,
		swap: (key, from, to) =>
			run(key, async (db) => {
				const done =
					from === null
						? await db.allAsync(PUT_NEW, [key, to])
						: await db.allAsync(PUT_OVER, [key, from, to]);
				return done.length > 0;
			}),
		entries: (prefix) =>
			run(prefix, async (db) => {
				const rows = await db.allAsync<Entry>(UNDER, [prefix, prefix + LAST]);
				// As for `get`: a long value may have come over without its end.
				await db.allAsync(ANY_READ);
				return rows.map(({ key, value }): [string, string] => [key, value]);
			}),
		keys: async (prefix) =>
			(await run(prefix, (db) => db.allAsync<Entry>(KEYS)))
				.map(({ key }) => key)
				.filter((key) => key.startsWith(prefix))
				.sort(),
	};
	const now = () => {
		if (!chosen) throw new StoreNotReady("The store is not open yet");
		return chosen;
	};
	return {
		store,
		choices: {
			get: (name) => now().get(CHOICES + name) ?? null,
			set(name, value) {
				const key = CHOICES + name;
				if (value === null) now().delete(key);
				else now().set(key, value);
				const saved =
					value === null ? store.delete(key) : store.set(key, value);
				saved.catch(() => undefined);
			},
			async clear() {
				for (const key of await store.keys(CHOICES)) await store.delete(key);
				chosen?.clear();
			},
		},
		forgetPlain: () =>
			durable(async (db) => {
				finishMove(deps, db);
			}),
		async wipe() {
			await cacheClosed(() =>
				closed(async () => {
					chosen?.clear();
					try {
						noteWipe(deps);
					} catch {
						// A full disk takes no note, and deleting is what frees it.
						await erase(deps);
					}
				}),
			);
			// Opening it is what wipes.
			await durable(async () => undefined);
		},
	};
}
