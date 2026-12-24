import { FIRST_RUN_KEY, type KeyValueStore, ValueDamaged } from "@/data/store";

// The Keychain on iOS outlives an uninstall; the files do not. A phone that
// opens with a token and no device file is a reinstall, and that token belongs
// to a session the person never chose to keep: it is dropped and they sign in
// again. The marker is written to the device file on the first run.

/** Whether this install has run before; a marker that is there and cannot be read is still a marker. */
const hasRun = (store: Pick<KeyValueStore, "get">): Promise<boolean> =>
	store.get(FIRST_RUN_KEY).then(
		(marker) => marker !== null,
		(error) => {
			if (error instanceof ValueDamaged) return true;
			throw error;
		},
	);

/** From here a start takes the session on the phone for the person's own. */
export async function markRun(store: KeyValueStore): Promise<void> {
	if (!(await hasRun(store)))
		await store.set(FIRST_RUN_KEY, new Date().toISOString());
}

/**
 * Ends the session of an earlier install, which no person chose to keep.
 * `clearSession` drops the token and the keys; while it rejects, the next
 * start tries again. True when it did.
 */
export async function clearStaleSession(
	store: KeyValueStore,
	clearSession: () => Promise<void>,
): Promise<boolean> {
	if (await hasRun(store)) return false;
	await clearSession();
	await markRun(store);
	return true;
}

/**
 * True when this was the first run and a server saved by an earlier install
 * was forgotten. Reads only: the marker is written by
 * clearStaleSession once a server is connected, so a phone that never
 * connected is not marked and a connected one is never asked again.
 */
export async function clearStaleServerOnFirstRun(
	store: Pick<KeyValueStore, "get">,
	clearServer: () => Promise<void>,
): Promise<boolean> {
	if (await hasRun(store)) return false;
	await clearServer();
	return true;
}
