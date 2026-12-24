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
		swap: (key, from, to) => store.swap(prefix + key, from, to),
		keys: async (under) =>
			(await store.keys(prefix + under)).map((key) => key.slice(prefix.length)),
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
