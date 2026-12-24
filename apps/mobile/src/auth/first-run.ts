import {
	FIRST_RUN_KEY,
	type KeyValueStore,
	ValueDamaged,
	WIPED,
} from "@/data/store";

// The Keychain on iOS outlives an uninstall; the SQLite store does not. A
// phone that opens with a token and an empty store is a reinstall, and that
// token belongs to a session the person never chose to keep: it is dropped
// and they sign in again. The marker is written to the store on the first run.
// A store that was wiped says so there: it keeps the server and nothing else.

/** The marker; one that is there and cannot be read is still a marker. */
const markerOf = (store: Pick<KeyValueStore, "get">): Promise<string | null> =>
	store.get(FIRST_RUN_KEY).catch((error) => {
		if (error instanceof ValueDamaged) return "damaged";
		throw error;
	});

/** From here a start takes the session on the phone for the person's own. */
export async function startFresh(store: KeyValueStore): Promise<void> {
	const marker = await markerOf(store);
	if (marker === null || marker === WIPED)
		await store.set(FIRST_RUN_KEY, new Date().toISOString());
}

/**
 * Ends a session no person chose to keep: a reinstall's, or one that
 * outlived its store. `clearSession` drops the token and the keys; while it
 * rejects, the next start tries again. True when it did.
 */
export async function clearStaleSession(
	store: KeyValueStore,
	clearSession: () => Promise<void>,
): Promise<boolean> {
	const marker = await markerOf(store);
	if (marker !== null && marker !== WIPED) return false;
	await clearSession();
	await startFresh(store);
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
	if ((await markerOf(store)) !== null) return false;
	await clearServer();
	return true;
}
