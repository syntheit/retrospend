import type { CacheStore, DurableStore } from "@retrospend/device-sync/types";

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
		swap: (key, from, to) => store.swap(prefix + key, from, to),
		keys: async (under) =>
			(await store.keys(prefix + under)).map((key) => key.slice(prefix.length)),
	};
}

/** Where one account's confirmed rows are in the app's store: `protectedRows:` names its cache file (data/device-store.ts). */
export const rowsPrefix = (accountScope: string): string =>
	`protectedRows:${accountScope}:`;

/** One account's confirmed rows in the app's store: they can be pulled again. */
export function cachePart(store: CacheStore, accountScope: string): CacheStore {
	const prefix = rowsPrefix(accountScope);
	return {
		entries: async (under) =>
			(await store.entries(prefix + under)).map(([key, value]) => [
				key.slice(prefix.length),
				value,
			]),
		commit: (entries) =>
			store.commit(
				[...entries].map(([key, value]): [string, string | null] => [
					prefix + key,
					value,
				]),
			),
	};
}

/** What survives a restart of a switch: which flow was under way, and its commit's key once that may have been sent. */
export interface Marker {
	flow: "on" | "off";
	sent?: string;
}
export interface MarkerStore {
	get(): Promise<Marker | null>;
	set(marker: Marker | null): Promise<void>;
}

/** That rows this phone gave back may still lie on the server in the clear, with a name for the run that did it. */
export interface StagedMark {
	get(): Promise<string | null>;
	set(run: string | null): Promise<void>;
}
const STAGED = "staged";
export const stagedMarkOf = (part: DurableStore): StagedMark => ({
	get: () => part.get(STAGED),
	set: (run) => (run === null ? part.delete(STAGED) : part.set(STAGED, run)),
});

const MARKER = "switch";

/** `part`: the account's (durablePart). */
export const markerOf = (part: DurableStore): MarkerStore => ({
	async get() {
		const value = await part.get(MARKER);
		return value ? (JSON.parse(value) as Marker) : null;
	},
	set: (marker) =>
		marker ? part.set(MARKER, JSON.stringify(marker)) : part.delete(MARKER),
});
