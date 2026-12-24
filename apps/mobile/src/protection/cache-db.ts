// The confirmed records and rows of a protected account on disk: the account's
// encrypted engine file (data/engine-db), which only one of the old engine and
// this store ever uses, as one table of keys and values. The vault can give all
// of it again, so without an encrypted file it is kept in memory.
import type { CacheStore } from "@retrospend/device-sync/types";
import type { SqlDriver } from "../data/engine-db/driver";
import { engineFileName, engineKeyName } from "../data/engine-db/names";
import {
	closeQuietly,
	type OpenDeps,
	openKeyed,
	wipeScope,
} from "../data/engine-db/open";
import { addToIndex } from "../data/engine-db/secrets";

const TABLE = "protected_cache";

export interface CacheDb {
	cache: CacheStore;
	close(): void;
}

function onDriver(db: SqlDriver): CacheStore {
	return {
		entries: async (prefix) =>
			db
				.all<{ key: string; value: string }>(
					`SELECT key, value FROM ${TABLE} WHERE substr(key, 1, ?) = ?`,
					[prefix.length, prefix],
				)
				.map(({ key, value }): [string, string] => [key, value]),
		async commit(entries) {
			const all = [...entries];
			db.transaction(() => {
				db.runMany(
					`INSERT INTO ${TABLE} (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
					all.filter(([, value]) => value !== null),
				);
				db.runMany(
					`DELETE FROM ${TABLE} WHERE key = ?`,
					all.flatMap(([key, value]) => (value === null ? [[key]] : [])),
				);
			});
		},
	};
}

/** Whether the file holds what the old engine kept. */
const isOldEngine = (db: SqlDriver) =>
	db.all("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name <> ?", [
		TABLE,
	]).length > 0;

/**
 * Opens the account's file and holds its lock until `close`, so a background
 * task in a JS context of its own never runs beside the app: opening throws
 * while another one has it. `memory` stands in when the phone has no cipher.
 */
export async function openCacheDb(
	deps: OpenDeps,
	scope: string,
	memory: () => CacheStore,
): Promise<CacheDb> {
	// Listed before the key or the file exist, so a sweep finds both.
	await addToIndex(deps.secrets, scope);
	const open = () =>
		openKeyed(deps, engineFileName(scope), engineKeyName(scope));
	let db = await open();
	if (db && db !== "no-cipher" && isOldEngine(db)) {
		closeQuietly(db);
		await wipeScope(deps, scope);
		await addToIndex(deps.secrets, scope);
		db = await open();
	}
	if (db === null || db === "no-cipher") {
		deps.log("no encrypted file, keeping the protected rows in memory");
		await wipeScope(deps, scope);
		return { cache: memory(), close: () => undefined };
	}
	try {
		// Taken by the first write and kept until the connection closes.
		db.exec("PRAGMA locking_mode = EXCLUSIVE");
		db.exec(
			`CREATE TABLE IF NOT EXISTS ${TABLE} (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL) WITHOUT ROWID`,
		);
		db.exec("PRAGMA user_version = 1");
	} catch (error) {
		closeQuietly(db);
		throw error;
	}
	const held = db;
	return { cache: onDriver(held), close: () => closeQuietly(held) };
}
