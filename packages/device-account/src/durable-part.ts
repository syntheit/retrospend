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

/** What the host keeps beside an account's rows: each can be told again, and is written by whoever hears it, without a turn. */
export type HostNotes = Pick<DurableStore, "get" | "set">;

export const notesPrefix = (accountScope: string): string =>
	`protectedNotes:${accountScope}:`;

/** One account's notes in the app's cache store. */
export function notesPart(store: HostNotes, accountScope: string): HostNotes {
	const prefix = notesPrefix(accountScope);
	return {
		get: (key) => store.get(prefix + key),
		set: (key, value) => store.set(prefix + key, value),
	};
}

/**
 * What survives a restart of a switch: which flow was under way, and its
 * commit's key once that may have been sent. That stays through later runs until
 * it is proven that this commit can never land any more (switch.ts, `run`).
 * `head`: the version of the vault's head that commit named, which the server
 * holds it to. `salt`: of the key set it proved itself to. `period`: the secret of a turn-on that has not come that far, for
 * the run that goes on with it. Once its commit may have happened the period may
 * have ended too, and is not used again.
 */
export interface Marker {
	flow: "on" | "off";
	sent?: string;
	head?: number;
	salt?: string;
	period?: string;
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

/** Its key in the account's part. */
export const MARKER = "switch";

/** `part`: the account's (durablePart). */
export const markerOf = (part: DurableStore): MarkerStore => ({
	async get() {
		const value = await part.get(MARKER);
		return value ? (JSON.parse(value) as Marker) : null;
	},
	set: (marker) =>
		marker ? part.set(MARKER, JSON.stringify(marker)) : part.delete(MARKER),
});
