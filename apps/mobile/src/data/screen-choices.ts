import { type AccountStore, type KeyValueStore, StoreNotReady } from "./store";

const PREFIX = "ui.";

/**
 * Small choices of the signed-in person that screens read while they draw
 * (searches, the last settle method, the People tab), so they are in memory
 * beside the account's cache. `get` and `set` throw StoreNotReady while
 * nobody's are shown.
 */
export function createScreenChoices() {
	let shown: { cache: KeyValueStore; values: Map<string, string> } | null =
		null;
	const now = () => {
		if (!shown) throw new StoreNotReady("Nobody's choices are open");
		return shown;
	};
	return {
		/** Whose they are from here on; null for nobody. */
		async show(store: AccountStore | null): Promise<void> {
			shown = null;
			if (!store) return;
			const { cache } = store;
			shown = { cache, values: new Map(await cache.entries(PREFIX)) };
		},
		get: (name: string): string | null =>
			now().values.get(PREFIX + name) ?? null,
		/** Null takes it out. */
		set(name: string, value: string | null): void {
			const { cache, values } = now();
			const key = PREFIX + name;
			if (value === null) values.delete(key);
			else values.set(key, value);
			cache.commit([[key, value]]).catch(() => undefined);
		},
		/** The session ended: none of them outlives it. */
		async clear(): Promise<void> {
			const cache = shown?.cache;
			shown = null;
			if (cache)
				await cache.commit(
					(await cache.keys(PREFIX)).map((key) => [key, null]),
				);
		},
	};
}
