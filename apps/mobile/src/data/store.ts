// The local store seam. Everything the phone keeps for offline use (the
// read cache, the outbox) sits on this one async key-value interface, so the
// engine is testable with the in-memory store and the app runs on SQLite.

export interface KeyValueStore {
	get(key: string): Promise<string | null>;
	set(key: string, value: string): Promise<void>;
	delete(key: string): Promise<void>;
	/** Every key that starts with the prefix, in ascending order. */
	keys(prefix: string): Promise<string[]>;
}

/** The key that says this install has run before (auth/first-run.ts): a store without it is a reinstall's. */
export const FIRST_RUN_KEY = "app:first-run";

/**
 * The store cannot be opened right now (the keystore is locked, or another
 * context holds it). It says nothing about what the store holds, so nobody may
 * read it as an empty store. The next call tries again.
 */
export class StoreNotReady extends Error {
	override readonly name = "StoreNotReady";
}

/** The key is there and its value can no longer be read: not the same as no value. */
export class ValueDamaged extends Error {
	override readonly name = "ValueDamaged";
}

export function createMemoryStore(): KeyValueStore {
	const map = new Map<string, string>();
	return {
		get: async (key) => map.get(key) ?? null,
		set: async (key, value) => {
			map.set(key, value);
		},
		delete: async (key) => {
			map.delete(key);
		},
		keys: async (prefix) =>
			[...map.keys()].filter((k) => k.startsWith(prefix)).sort(),
	};
}
