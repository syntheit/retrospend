import { failureKind, type SqlDriver } from "./engine-db/driver";
import {
	closeQuietly,
	type OpenDeps,
	openKeyed,
	WAIT_FOR_LOCK,
} from "./engine-db/open";
import type { KeyValueStore } from "./store";

// The app's key-value store on disk: the read cache, the outbox, undo tokens,
// the error log and the push state, in one SQLCipher file whose random key is
// in the keystore. Earlier builds kept the same table in a plain file
// (expo-sqlite's kv-store); the first open moves it over and removes it.

export const STORE_FILE = "retrospend-store.db";
export const STORE_KEY = "retrospend.store.key";
/** The file expo-sqlite/kv-store used, in the same folder. */
export const PLAIN_FILE = "ExpoSQLiteStorage";
const LOCK_FILE = "retrospend-store-lock.db";

const TABLE =
	"CREATE TABLE IF NOT EXISTS storage (key TEXT PRIMARY KEY NOT NULL, value TEXT)";
const READ = "SELECT value FROM storage WHERE key = ?";
const WRITE =
	"INSERT INTO storage (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value";
const REMOVE = "DELETE FROM storage WHERE key = ?";
const READ_ALL = "SELECT key, value FROM storage WHERE value IS NOT NULL";

type Entry = { key: string; value: string };

// How far the move from the plain file has come, in the encrypted file's own
// user_version, so the answer is lost only together with the data.
const NOT_COPIED = 0;
const COPIED = 1;
const PLAIN_GONE = 2;

const moved = (db: SqlDriver) =>
	db.all<{ user_version: number }>("PRAGMA user_version")[0]?.user_version ??
	NOT_COPIED;

/**
 * The store cannot be opened right now (the keystore is locked, or another
 * context holds it). It says nothing about what the store holds, so nobody may
 * read it as an empty store. The next call tries again.
 */
export class StoreNotReady extends Error {
	override readonly name = "StoreNotReady";
}

async function openStoreFile(deps: OpenDeps): Promise<SqlDriver | null> {
	const db = await openKeyed(deps, STORE_FILE, STORE_KEY);
	if (db === null) throw new Error("A new store file did not open");
	if (db === "no-cipher") return null;
	db.exec(TABLE);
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

/** Copies every entry, then reads them back the way the next start will: a new connection, the key from the keystore. */
async function copyPlain(deps: OpenDeps, db: SqlDriver): Promise<void> {
	const old = withPlain(deps, (plain) => plain.all<Entry>(READ_ALL)) ?? [];
	db.transaction(() =>
		db.runMany(
			WRITE,
			old.map(({ key, value }) => [key, value]),
		),
	);
	const again = await openStoreFile(deps);
	if (again === null) throw new Error("The copy did not open");
	try {
		const kept = new Map(
			again.all<Entry>(READ_ALL).map(({ key, value }) => [key, value]),
		);
		if (!old.every(({ key, value }) => kept.get(key) === value))
			throw new Error("The copy does not match");
	} finally {
		closeQuietly(again);
	}
	// From here the plain file is never read again: what the app deletes from
	// the store must not come back from it.
	db.exec(`PRAGMA user_version = ${COPIED}`);
}

/**
 * Overwrites the plain rows, then deletes the file with its journal files.
 * True when the rows are gone; the file itself may outlive a failed delete,
 * empty. False is tried again at the next start.
 */
function removePlain(deps: OpenDeps): boolean {
	let emptied = false;
	try {
		withPlain(deps, (plain) => {
			// A journal on disk would write the rows out once more.
			plain.exec("PRAGMA journal_mode = MEMORY");
			plain.exec("PRAGMA secure_delete = ON");
			plain.exec("DELETE FROM storage");
		});
		emptied = true;
	} catch (error) {
		deps.log("the old plain store was not emptied", failureKind(error));
	}
	deps.deleteFile(PLAIN_FILE);
	return emptied;
}

/**
 * Opens the store, moving the plain one into it first. One JS context at a
 * time: two that both found no key would each make one, and the file written
 * under the key that lost could never be read again. The keystore has no lock
 * to offer, so an empty database is it: SQLite holds the lock for the
 * connection and drops it when the connection closes or the app dies.
 *
 * A build without SQLCipher gets the plain file only where `allowPlain` says
 * so (development). Anywhere else it throws and leaves the files alone.
 */
export async function openDeviceStore(
	deps: OpenDeps,
	allowPlain: boolean,
): Promise<SqlDriver> {
	const lock = deps.openFile(LOCK_FILE);
	try {
		lock.exec(WAIT_FOR_LOCK);
		lock.exec("BEGIN IMMEDIATE");
		const db = await openStoreFile(deps);
		if (db === null) {
			if (!allowPlain) throw new Error("This build has no cipher");
			const plain = deps.openFile(PLAIN_FILE);
			plain.exec(TABLE);
			return plain;
		}
		try {
			if (moved(db) === NOT_COPIED) await copyPlain(deps, db);
			if (moved(db) === COPIED && removePlain(deps))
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

export function createDeviceStore(
	deps: OpenDeps,
	allowPlain: boolean,
): DeviceStore {
	let opened: SqlDriver | null = null;
	let opening: Promise<SqlDriver> | null = null;

	async function open(): Promise<SqlDriver> {
		try {
			opened = await openDeviceStore(deps, allowPlain);
			return opened;
		} catch (error) {
			deps.log("the store is not ready", failureKind(error));
			throw new StoreNotReady("The store cannot be opened right now");
		} finally {
			// A failed open is not kept: the next call tries again.
			opening = null;
		}
	}
	const ready = async () => {
		if (opened) return opened;
		opening ??= open();
		return opening;
	};
	const now = () => {
		if (!opened) throw new StoreNotReady("The store is not open yet");
		return opened;
	};

	const store: KeyValueStore = {
		get: async (key) =>
			(await (await ready()).allAsync<Entry>(READ, [key]))[0]?.value ?? null,
		set: async (key, value) => (await ready()).runAsync(WRITE, [key, value]),
		delete: async (key) => (await ready()).runAsync(REMOVE, [key]),
		keys: async (prefix) =>
			(await (await ready()).allAsync<Entry>("SELECT key FROM storage"))
				.map(({ key }) => key)
				.filter((key) => key.startsWith(prefix))
				.sort(),
	};
	return {
		store,
		choices: {
			get: (name) => now().all<Entry>(READ, [CHOICES + name])[0]?.value ?? null,
			set: (name, value) => now().run(WRITE, [CHOICES + name, value]),
			delete: (name) => now().run(REMOVE, [CHOICES + name]),
			clear: async () => {
				for (const key of await store.keys(CHOICES)) await store.delete(key);
			},
		},
	};
}
