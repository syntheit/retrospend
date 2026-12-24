import { isDamage } from "./engine-db/driver";
import { closeQuietly, type OpenDeps } from "./engine-db/open";
import { type Row, readRows } from "./kv-file";
import { discardedKey, queueKeys } from "./outbox-keys";
import { accountScope } from "./scope";

// The one plain file earlier builds kept, for every account on the phone
// together (expo-sqlite's kv-store). Its rows are sorted by the account they
// name, so that each goes into the account's own files (device-store.ts), and
// are then removed for good. Whenever it is there with rows an earlier build
// has run since, so what it says is newer than what those files hold.

/** The file expo-sqlite/kv-store used, in the same folder. */
export const PLAIN_FILE = "ExpoSQLiteStorage";

export interface MoveDeps
	extends Pick<OpenDeps, "openFile" | "deleteFile" | "log"> {
	/** The names of the files in the database folder. */
	listFiles(): string[];
}

/** The old file is there and not even its keys can be read. */
export class OldFileShut extends Error {
	override readonly name = "OldFileShut";
}

export interface OldAccount {
	scope: string;
	durable: Row[];
	cache: Row[];
	/** The keys of these rows as they are in the old file. */
	keys: string[];
}
export interface OldStore {
	/** An earlier build has run on it: then it says who is signed in, or that nobody is. */
	ran: boolean;
	/** The account whose profile it kept. */
	signedIn: { baseUrl: string; meId: string } | null;
	accounts: OldAccount[];
	/** What names no account. */
	device: Row[];
	/** All of it but the reads: the same text means nothing was written since. */
	text(): string;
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

function sort(rows: readonly Row[], marker: string): OldStore {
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
	const device: Row[] = [];
	for (const [key, value] of rows) {
		const scope =
			SCOPE.exec(key)?.[0] ??
			profiles.get(key) ??
			(ARMED.includes(key) ? scopeIn(value) : null) ??
			(key.startsWith("ui.") ? who : null);
		if (!scope) {
			// What is left of a profile or a choice names nobody any more.
			if (!CACHED.test(key)) device.push([key, value ?? ""]);
			continue;
		}
		const account = accounts.get(scope) ?? {
			scope,
			durable: [],
			cache: [],
			keys: [],
		};
		accounts.set(scope, account);
		account.keys.push(key);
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
		ran: rows.some(([key]) => key === marker),
		signedIn,
		accounts: [...accounts.values()],
		device,
		text: () =>
			JSON.stringify(
				rows.filter(([key]) => !CACHED.test(key) || profiles.has(key)),
			),
	};
}

/** What the old file holds, by account; null when there is none. Throws OldFileShut when it is there and shut. */
export function readOld(
	deps: MoveDeps,
	marker: string,
	onLost: () => void = () => {},
): OldStore | null {
	if (!deps.listFiles().includes(PLAIN_FILE)) return null;
	try {
		const rows = readRows(() => deps.openFile(PLAIN_FILE));
		if (rows.some(([, value]) => value === null)) onLost();
		return sort(rows, marker);
	} catch (error) {
		if (isDamage(error))
			throw new OldFileShut("Not readable", { cause: error });
		throw error;
	}
}

/**
 * Overwrites the rows of the old file, all but `keep`, with nothing of them
 * going to a journal, and deletes the file once it holds none. Throws when they
 * are still there.
 */
export function dropOld(deps: MoveDeps, keep: ReadonlySet<string>): void {
	if (!deps.listFiles().includes(PLAIN_FILE)) return;
	const plain = deps.openFile(PLAIN_FILE);
	let left = 0;
	try {
		plain.exec("PRAGMA journal_mode = MEMORY");
		plain.exec("PRAGMA secure_delete = ON");
		if (keep.size === 0) plain.exec("DELETE FROM storage");
		else {
			const keys = plain.all<{ key: string }>("SELECT key FROM storage");
			const going = keys.filter(({ key }) => !keep.has(key));
			// All or none: the text of a file that stays must be the one it had.
			plain.transaction(() =>
				plain.runMany(
					"DELETE FROM storage WHERE key = ?",
					going.map(({ key }) => [key]),
				),
			);
			left = keys.length - going.length;
		}
	} finally {
		closeQuietly(plain);
	}
	if (left === 0) deps.deleteFile(PLAIN_FILE);
}

/**
 * What to write so that a queue takes an older build's rows in: each entry goes
 * behind the ones that wait, in the order it had. An entry both hold is there
 * once, as the older build left it; one that either has sent is not sent again.
 */
export function mergeQueue(
	scope: string,
	mine: readonly Row[],
	old: readonly Row[],
): [key: string, value: string | null][] {
	const keys = queueKeys(scope);
	const values = new Map(mine);
	const waiting = new Map<string, string>();
	const sent = new Map<string, string>();
	const gone = new Set<string>();
	let base = Number(values.get(keys.count)) || 0;
	for (const [key] of mine) {
		const place = keys.read(key);
		if (!place) continue;
		base = Math.max(base, place.seq || 0);
		if (place.discarded) gone.add(place.clientId);
		else (place.list === "acked" ? sent : waiting).set(place.clientId, key);
	}
	const changes = new Map<string, string | null>();
	/** The last place in the old queue that was given one behind these. */
	let top = 0;
	for (const [key, value] of old) {
		if (key === keys.count) continue;
		const place = keys.read(key);
		if (!place) {
			// An undo's generation only ever goes up: its key is never used twice.
			const higher = Math.max(Number(value), Number(values.get(key) ?? 0));
			changes.set(key, key.startsWith(keys.undo) ? String(higher || 0) : value);
			continue;
		}
		const { list, discarded, seq, clientId } = place;
		const behind = () => {
			top = Math.max(top, seq);
			return keys.at(list, base + seq, clientId);
		};
		const here = waiting.get(clientId);
		if (discarded) {
			if (!here && !gone.has(clientId))
				changes.set(discardedKey(behind()), value);
		} else if (list === "acked") {
			if (here) changes.set(here, null);
			changes.set(sent.get(clientId) ?? behind(), value);
		} else if (here) {
			if (value !== "") changes.set(here, value);
		} else if (!sent.has(clientId)) changes.set(behind(), value);
	}
	if (top > 0) changes.set(keys.count, String(base + top));
	return [...changes];
}
