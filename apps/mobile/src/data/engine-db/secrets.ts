import { ENGINE_INDEX_NAME, isEngineScope } from "./names";

// A database key lives in the platform keystore (keystore.ts) under a name its
// owner picks (per account and server, for the engine and for the key-value
// store), with the bearer token's accessibility class: this device only, never
// in a backup. The index lists every engine scope that may hold a file or a key:
// a scope is added before either exists, so a sweep can always find them.

export interface SecretStore {
	get(name: string): Promise<string | null>;
	set(name: string, value: string): Promise<void>;
	delete(name: string): Promise<void>;
}

/** Where the bytes come from. Must be a platform secure generator; there is no fallback. */
export type RandomBytes = (count: number) => Promise<Uint8Array>;

const KEY_BYTES = 32;
const KEY_PATTERN = /^[0-9a-f]{64}$/;

export const isKey = (value: string | null): value is string =>
	value !== null && KEY_PATTERN.test(value);

/** The key saved under a name, or null when there is none or it is not a key. Throws when the keystore cannot be read now. */
export async function readKey(
	secrets: SecretStore,
	keyName: string,
): Promise<string | null> {
	const saved = await secrets.get(keyName);
	return isKey(saved) ? saved : null;
}

/**
 * Makes a new key and saves it, replacing any other, then reads it back: a
 * keystore that does not keep it would leave a file nobody can open. Throws
 * when the generator gives anything but 32 bytes that are not all zero (a
 * stuck generator) or the keystore does not hold the key.
 */
export async function createKey(
	secrets: SecretStore,
	random: RandomBytes,
	keyName: string,
): Promise<string> {
	const bytes = await random(KEY_BYTES);
	if (bytes.length !== KEY_BYTES || bytes.every((b) => b === 0))
		throw new Error("The random generator gave no usable key");
	const key = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(
		"",
	);
	await secrets.set(keyName, key);
	if ((await secrets.get(keyName)) !== key)
		throw new Error("The keystore did not keep the key");
	return key;
}

// Index changes read, change and write one value, so they run one at a time.
let queue: Promise<unknown> = Promise.resolve();
const serialized = <T>(work: () => Promise<T>): Promise<T> => {
	const run = queue.then(work, work);
	queue = run.catch(() => undefined);
	return run;
};

/** The index value is there but is not a list. It is left as it is: it may be all that names a file. */
export class IndexUnreadable extends Error {
	override readonly name = "IndexUnreadable";
}

/** The scopes in the index. Throws IndexUnreadable for a value that is not a JSON list. */
export async function readIndex(secrets: SecretStore): Promise<string[]> {
	const saved = await secrets.get(ENGINE_INDEX_NAME);
	if (saved === null) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(saved);
	} catch {
		throw new IndexUnreadable("The engine index is not JSON");
	}
	if (!Array.isArray(parsed))
		throw new IndexUnreadable("The engine index is not a list");
	return parsed.filter(isEngineScope);
}

const changeIndex = (
	secrets: SecretStore,
	change: (scopes: string[]) => string[],
) =>
	serialized(async () => {
		const before = await readIndex(secrets);
		const after = change(before);
		if (after.length !== before.length)
			await secrets.set(ENGINE_INDEX_NAME, JSON.stringify(after));
	});

/** Throws IndexUnreadable rather than write over text it cannot read: nothing may be created unlisted. */
export const addToIndex = (secrets: SecretStore, scope: string) =>
	changeIndex(secrets, (all) => (all.includes(scope) ? all : [...all, scope]));

/** An index that cannot be read has nothing to take out; its text stays as it is. */
export const removeFromIndex = (secrets: SecretStore, scope: string) =>
	changeIndex(secrets, (all) => all.filter((s) => s !== scope)).catch(
		(error) => {
			if (!(error instanceof IndexUnreadable)) throw error;
		},
	);
