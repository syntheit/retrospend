// The local store seam. Everything the phone keeps for offline use (the
// read cache, the outbox) sits on this one async key-value interface, so the
// engine is testable with the in-memory store and the app runs on SQLite.

export interface KeyValueStore {
	get(key: string): Promise<string | null>;
	set(key: string, value: string): Promise<void>;
	delete(key: string): Promise<void>;
	/** Every key that starts with the prefix, in ascending order. */
	keys(prefix: string): Promise<string[]>;
	/** All of the entries or none; null deletes. When it rejects, nothing changed. */
	commit(entries: Iterable<[key: string, value: string | null]>): Promise<void>;
}

/** The key that says this install has run before (auth/first-run.ts): a store without it is a reinstall's. */
export const FIRST_RUN_KEY = "app:first-run";
/** Its value in a store made after a wipe: no reinstall, so the saved server stays, but the session on the phone is nobody's. */
export const WIPED = "wiped";

/**
 * The store cannot be opened right now (the keystore is locked, or another
 * context holds it). It says nothing about what the store holds, so nobody may
 * read it as an empty store. The next call tries again.
 */
export class StoreNotReady extends Error {
	override readonly name = "StoreNotReady";
}

/**
 * The value can no longer be read or changed: not the same as no value. `key`
 * is the one it is about, null when the store cannot tell which of a commit's.
 */
export class ValueDamaged extends Error {
	override readonly name = "ValueDamaged";
	readonly key: string | null;
	constructor(key: string | null) {
		super("The value cannot be read or changed");
		this.key = key;
	}
}

export function createMemoryStore(): KeyValueStore {
	const map = new Map<string, string>();
	const commit: KeyValueStore["commit"] = async (entries) => {
		for (const [key, value] of entries)
			if (value === null) map.delete(key);
			else map.set(key, value);
	};
	return {
		get: async (key) => map.get(key) ?? null,
		set: (key, value) => commit([[key, value]]),
		delete: (key) => commit([[key, null]]),
		commit,
		keys: async (prefix) =>
			[...map.keys()].filter((k) => k.startsWith(prefix)).sort(),
	};
}
