// The one list of what the durable store holds, and what each entry is worth
// when an account leaves the phone. The store is only opened through
// `openStored`, which takes a name of this list, so an entry without a mark
// does not compile.
import type { DurableStore } from "./types";

/**
 * - `unsent`: content only this phone may have. Whoever would lose it asks first
 *   (countUnsent, action-log.ts), and it goes when the person signs out anyway.
 * - `bookkeeping`: worth nothing without the content above; goes with it.
 * - `kept`: outlives a sign-out, and goes when protection ends.
 */
type Mark = "unsent" | "bookkeeping" | "kept";

export const STORED = {
	action: "unsent",
	issue: "unsent",
	aside: "unsent",
	batch: "bookkeeping",
	undo: "bookkeeping",
	note: "bookkeeping",
	rates: "bookkeeping",
	phone: "kept",
	vault: "kept",
	lease: "kept",
} as const satisfies Record<string, Mark>;

export type StoredName = keyof typeof STORED;
export type NamesMarked<M extends Mark> = {
	[N in StoredName]: (typeof STORED)[N] extends M ? N : never;
}[StoredName];

export const namesMarked = <M extends Mark>(mark: M) =>
	(Object.keys(STORED) as StoredName[]).filter(
		(name): name is NamesMarked<M> => STORED[name] === mark,
	);

/** `name` alone for a single entry, `name:id` for one of many. */
export const storedKey = (name: StoredName, id?: string) =>
	id === undefined ? name : `${name}:${id}`;

/** Every key of an entry's name, whether it is a single one or one of many. */
export async function keysOf(
	store: Pick<DurableStore, "keys">,
	name: StoredName,
): Promise<string[]> {
	const keys = await store.keys(name);
	return keys.filter((key) => key === name || key.startsWith(`${name}:`));
}

/** Another opener took over: what this one holds in memory is old. */
export class LeaseLost extends Error {
	override readonly name = "LeaseLost";
}

export type Stored = ReturnType<typeof openStored>;

/**
 * The durable store as one opener last saw it. A changed entry is only written
 * over what this opener read there: one that slept through its lease finds
 * another text, and stops instead of putting its old state over the newer one.
 */
export function openStored(store: DurableStore) {
	const seen = new Map<string, string>();

	async function read<T>(name: StoredName, id?: string): Promise<T | null> {
		const key = storedKey(name, id);
		const text = await store.get(key);
		if (text === null) seen.delete(key);
		else seen.set(key, text);
		return text === null ? null : (JSON.parse(text) as T);
	}
	/** Writes the entry only where there is none; answers whether it did. */
	async function add(
		name: StoredName,
		id: string | undefined,
		value: unknown,
	): Promise<boolean> {
		const key = storedKey(name, id);
		const text = JSON.stringify(value);
		if (!(await store.swap(key, null, text))) return false;
		seen.set(key, text);
		return true;
	}

	return {
		read,
		add,
		async put(name: StoredName, id: string | undefined, value: unknown) {
			const key = storedKey(name, id);
			const text = JSON.stringify(value);
			const before = seen.get(key) ?? null;
			if (before === text) return;
			if (!(await store.swap(key, before, text))) throw new LeaseLost();
			seen.set(key, text);
		},
		async delete(name: StoredName, id?: string): Promise<void> {
			const key = storedKey(name, id);
			await store.delete(key);
			seen.delete(key);
		},
		/** Every entry `name:<id>`, by id, in ascending order. One that another opener deleted is forgotten, or it could never be written again. */
		async all<T>(name: StoredName): Promise<[id: string, value: T][]> {
			const out: [string, T][] = [];
			const keys = new Set(await keysOf(store, name));
			for (const key of seen.keys())
				if (key.startsWith(`${name}:`) && !keys.has(key)) seen.delete(key);
			for (const key of keys) {
				const id = key.slice(name.length + 1);
				const value = await read<T>(name, id);
				if (value !== null) out.push([id, value]);
			}
			return out;
		},
		/** For what has one writer and no lease: the router's notes. */
		set: (name: StoredName, id: string, value: unknown) =>
			store.set(storedKey(name, id), JSON.stringify(value)),
	};
}
