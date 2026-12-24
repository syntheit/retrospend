/** The store's notes, in memory. */
import type { PersonalStore } from "../src";

export function memoryNotes(
	map = new Map<string, unknown>(),
): PersonalStore["notes"] {
	return {
		all: async () => [...map],
		set: async (key, value) => {
			map.set(key, value);
		},
		delete: async (key) => {
			map.delete(key);
		},
	};
}
