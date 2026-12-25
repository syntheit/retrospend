// The two stores in memory: for reading a fresh copy back at turn-on, and tests.
import { LeaseLost } from "./stored-keys";
import type { CacheStore, DurableStore } from "./types";

export function memoryStore(): DurableStore & CacheStore {
	const map = new Map<string, string>();
	let kept = 0;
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
		swap: async (key, from, to) => {
			if ((map.get(key) ?? null) !== from) return false;
			map.set(key, to);
			return true;
		},
		keys: async (prefix) => under(prefix).map(([key]) => key),
		entries: async (prefix) => under(prefix),
		commit: async (entries, turn) => {
			if (turn < kept) throw new LeaseLost();
			kept = turn;
			for (const [key, value] of entries)
				value === null ? map.delete(key) : map.set(key, value);
		},
	};
}
