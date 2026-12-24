// The two stores in memory: for reading a fresh copy back at turn-on, and tests.
import type { CacheStore, DurableStore } from "./types";

export function memoryStore(): DurableStore & CacheStore {
	const map = new Map<string, string>();
	const under = (prefix: string) =>
		[...map].filter(([key]) => key.startsWith(prefix)).sort();
	return {
		get: async (key) => map.get(key) ?? null,
		set: async (key, value) => {
			map.set(key, value);
		},
		delete: async (key) => {
			map.delete(key);
		},
		keys: async (prefix) => under(prefix).map(([key]) => key),
		entries: async (prefix) => under(prefix),
		commit: async (entries) => {
			for (const [key, value] of entries)
				value === null ? map.delete(key) : map.set(key, value);
		},
	};
}
