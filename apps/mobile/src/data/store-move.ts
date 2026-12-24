import { failureKind, type SqlDriver } from "./engine-db/driver";
import { closeQuietly, type OpenDeps } from "./engine-db/open";
import { isKey } from "./engine-db/secrets";
import { type Row, readRows } from "./kv-file";
import { accountScope } from "./scope";

// The files earlier builds kept, for every account on the phone together: one
// plain file (expo-sqlite's kv-store), or in builds that were only tested two
// encrypted ones. Their rows are sorted by the account they name, copied into
// each account's own files (device-store.ts) and then removed for good.

/** The file expo-sqlite/kv-store used, in the same folder. */
export const PLAIN_FILE = "ExpoSQLiteStorage";
export const SHARED_FILES = ["retrospend-store.db", "retrospend-cache.db"];
export const SHARED_KEYS = ["retrospend.store.key", "retrospend.cache.key"];
/** The shared durable file's user_version from the moment it held everything the plain one did. */
const SHARED_FILLED = 2;

export interface MoveDeps
	extends Pick<OpenDeps, "secrets" | "openFile" | "deleteFile" | "log"> {
	/** The names of the files in the database folder. */
	listFiles(): string[];
	/** Opens an encrypted file with its key. */
	openKeyed(file: string, key: string): SqlDriver;
}

/** The old file is there and cannot be read as a whole: no key for it, or no database. It may still be another time. */
export class OldFileShut extends Error {
	override readonly name = "OldFileShut";
}

export interface OldAccount {
	scope: string;
	durable: Row[];
	cache: Row[];
}
interface OldStore {
	/** The account whose profile it kept: who was signed in. */
	signedIn: { baseUrl: string; meId: string } | null;
	accounts: OldAccount[];
	/** What names no account. */
	device: Row[];
	/** The keys it held of one account, as they are in the old file. */
	keysOf(scope: string): string[];
}

/** An account's scope (scope.ts), wherever in a key it stands. */
const SCOPE = /https?:\/\/[^|]+\|[^:]+/;
const PROFILE = /^cache:(https?:\/\/[^|]+):me$/;
const CACHED = /^(cache:|ui\.)/;
/** Background work was on for the account its value names. */
const ARMED = ["push.enabled", "poster.enabled"];

function json(value: string | null): Record<string, unknown> | null {
	try {
		return JSON.parse(value ?? "null");
	} catch {
		return null;
	}
}
const scopeIn = (value: string | null): string | null => {
	const { baseUrl, meId } = json(value) ?? {};
	return typeof baseUrl === "string" && typeof meId === "string"
		? accountScope(baseUrl, meId)
		: null;
};

function sort(rows: readonly Row[]): OldStore {
	let signedIn: OldStore["signedIn"] = null;
	const profiles = new Map<string, string>();
	for (const [key, value] of rows) {
		const baseUrl = PROFILE.exec(key)?.[1];
		const id = (json(value)?.data as { id?: unknown } | undefined)?.id;
		if (!baseUrl || typeof id !== "string") continue;
		profiles.set(key, accountScope(baseUrl, id));
		signedIn ??= { baseUrl, meId: id };
	}
	const who = signedIn && accountScope(signedIn.baseUrl, signedIn.meId);
	const accounts = new Map<string, OldAccount>();
	const held = new Map<string, string[]>();
	const device: Row[] = [];
	for (const [key, value] of rows) {
		// A sign-out one of the tested builds had not ended.
		if (key === "app:leaving") continue;
		const scope =
			SCOPE.exec(key)?.[0] ??
			profiles.get(key) ??
			(ARMED.includes(key) ? scopeIn(value) : null) ??
			(key.startsWith("ui.") ? who : null);
		if (!scope) {
			// What is left of a profile or a choice names nobody any more.
			if (!CACHED.test(key) && value !== null) device.push([key, value]);
			continue;
		}
		const account = accounts.get(scope) ?? { scope, durable: [], cache: [] };
		accounts.set(scope, account);
		held.set(scope, [...(held.get(scope) ?? []), key]);
		if (!CACHED.test(key))
			// The queue lists an entry with no text as one that cannot be read.
			account.durable.push([key, value ?? ""]);
		else if (value !== null)
			account.cache.push([
				profiles.has(key) ? `cache:${scope}:me` : key,
				value,
			]);
	}
	return {
		signedIn,
		accounts: [...accounts.values()],
		device,
		keysOf: (scope) => held.get(scope) ?? [],
	};
}

type Open = () => SqlDriver;

/** The tested builds' two files, once they held everything: the durable one first. */
async function sharedFiles(deps: MoveDeps): Promise<Open[]> {
	const files = deps.listFiles();
	const [durable = "", cache = ""] = SHARED_FILES;
	if (!files.includes(durable)) return [];
	const [key = null, cacheKey = null] = await Promise.all(
		SHARED_KEYS.map((name) => deps.secrets.get(name)),
	);
	if (!isKey(key)) throw new OldFileShut("No key");
	const open = () => deps.openKeyed(durable, key);
	const db = open();
	const [filled] = db.all<{ user_version: number }>("PRAGMA user_version");
	closeQuietly(db);
	if ((filled?.user_version ?? 0) < SHARED_FILLED) return [];
	return files.includes(cache) && isKey(cacheKey)
		? [open, () => deps.openKeyed(cache, cacheKey)]
		: [open];
}

/** What the old files hold, by account. Throws OldFileShut when they are there and shut. */
export async function readOld(
	deps: MoveDeps,
	onLost: () => void = () => {},
): Promise<OldStore> {
	try {
		const [shared, cache] = await sharedFiles(deps);
		const plain = deps.listFiles().includes(PLAIN_FILE);
		const rows: Row[] = [];
		if (shared) rows.push(...readRows(shared));
		else if (plain) rows.push(...readRows(() => deps.openFile(PLAIN_FILE)));
		try {
			if (cache) rows.push(...readRows(cache));
		} catch (error) {
			deps.log("the old cache was not copied", failureKind(error));
		}
		if (rows.some(([, value]) => value === null)) onLost();
		return sort(rows);
	} catch (error) {
		if (["corrupt", "notadb"].includes(failureKind(error)))
			throw new OldFileShut("Not readable", { cause: error });
		throw error;
	}
}

/** Runs `work` on the plain file with nothing of it going to a journal on disk. */
function onPlain(deps: MoveDeps, work: (plain: SqlDriver) => void): void {
	const plain = deps.openFile(PLAIN_FILE);
	try {
		plain.exec("PRAGMA journal_mode = MEMORY");
		plain.exec("PRAGMA secure_delete = ON");
		work(plain);
	} finally {
		closeQuietly(plain);
	}
}

/** Overwrites the plain rows and deletes the old files with their keys. False while something of them can still be read. */
export async function removeOld(deps: MoveDeps): Promise<boolean> {
	const files = deps.listFiles();
	if (files.includes(PLAIN_FILE)) {
		try {
			onPlain(deps, (plain) => plain.exec("DELETE FROM storage"));
		} catch (error) {
			deps.log("the old plain store was not emptied", failureKind(error));
		}
		deps.deleteFile(PLAIN_FILE);
	}
	const shared = SHARED_FILES.filter((file) => files.includes(file));
	for (const file of shared) deps.deleteFile(file);
	const keys = await Promise.allSettled(
		SHARED_KEYS.map((name) => deps.secrets.delete(name)),
	);
	const left = deps.listFiles();
	return (
		!left.includes(PLAIN_FILE) &&
		(keys.every((key) => key.status === "fulfilled") ||
			!SHARED_FILES.some((file) => left.includes(file)))
	);
}

/**
 * A person signs out while the move cannot be made (a full disk, most likely):
 * the rows of whoever was signed in on this server go from the old file, and
 * every other account's stay for the move. A file that is shut opens for
 * nobody, so with the person's yes it goes whole. Answers the account, null for
 * a file that was shut. Rejects when it cannot tell whose rows to take, or
 * cannot take them.
 */
export async function leaveOld(
	deps: MoveDeps,
	baseUrl: string,
): Promise<string | null> {
	let old: OldStore;
	try {
		old = await readOld(deps);
	} catch (error) {
		if (error instanceof OldFileShut && (await removeOld(deps))) return null;
		throw error;
	}
	const { signedIn } = old;
	if (signedIn?.baseUrl !== baseUrl) throw new Error("Whose rows is not known");
	const scope = accountScope(baseUrl, signedIn.meId);
	const keys = old.keysOf(scope);
	const drop = (db: SqlDriver) =>
		db.transaction(() =>
			db.runMany(
				"DELETE FROM storage WHERE key = ?",
				keys.map((key) => [key]),
			),
		);
	for (const open of await sharedFiles(deps)) {
		const db = open();
		try {
			drop(db);
		} finally {
			closeQuietly(db);
		}
	}
	if (deps.listFiles().includes(PLAIN_FILE)) onPlain(deps, drop);
	return scope;
}
