import type { DurableStore } from "@retrospend/device-sync/types";

/** One account's part of the app's durable store. */
export function durablePart(
	store: DurableStore,
	accountScope: string,
): DurableStore {
	const prefix = `protected:${accountScope}:`;
	return {
		get: (key) => store.get(prefix + key),
		set: (key, value) => store.set(prefix + key, value),
		delete: (key) => store.delete(prefix + key),
		keys: async (under) =>
			(await store.keys(prefix + under)).map((key) => key.slice(prefix.length)),
	};
}
