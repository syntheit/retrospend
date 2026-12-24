import { type KeyValueStore, ValueDamaged } from "@/data/store";
import { secureStore } from "@/lib/secure-store";
import { tokenKey } from "./token-store";

// What a sign-out has begun and not ended, so the next start can finish exactly
// that: whose session it was and what the person agreed to lose. Kept in the
// store, or in the keystore while the store takes no write (a full disk, a file
// that does not open). Nobody signs in while one is pending.

/**
 * The unsent changes the person agreed to lose before the button: the
 * account's own, or everyone's on this phone, when nobody could read them.
 */
export type Discard = "mine" | "everyone";

export interface LeavingNote {
	id: string;
	server: string;
	/** Null when the profile was not known. */
	meId: string | null;
	/** Null: the unsent changes stay. */
	discard: Discard | null;
	/** The account is being deleted and nobody knows yet whether the server did it. */
	deleting?: boolean;
}
type Kept = LeavingNote | { done: string };

const KEY = "app:leaving";
const ITEM = "retrospend.leaving";

export const newNote = (note: Omit<LeavingNote, "id">): LeavingNote => ({
	id: `${Date.now()}-${Math.random()}`,
	...note,
});

function parse(text: string | null): Kept | null {
	try {
		return text === null ? null : (JSON.parse(text) as Kept);
	} catch {
		return null;
	}
}

/** Rejects when neither place takes it. */
export const writeNote = (
	store: KeyValueStore,
	note: LeavingNote,
): Promise<void> =>
	store
		.set(KEY, JSON.stringify(note))
		.catch(() => secureStore.setItemAsync(ITEM, JSON.stringify(note)));

async function readNote(store: KeyValueStore): Promise<LeavingNote | null> {
	const kept = parse(
		await store.get(KEY).catch((error) => {
			if (error instanceof ValueDamaged) return null;
			throw error;
		}),
	);
	if (kept && !("done" in kept)) return kept;
	const spare = parse(await secureStore.getItemAsync(ITEM));
	// Android can bring back an item it only deleted in memory: one that was finished is not run again.
	return spare && !("done" in spare) && spare.id !== kept?.done ? spare : null;
}

/** Takes the note back: finished, or the server refused the deletion. Rejects while it can still be read. */
export async function endNote(
	store: KeyValueStore,
	{ id }: LeavingNote,
): Promise<void> {
	await store.set(KEY, JSON.stringify({ done: id })).catch((error) => {
		// A damaged one is not read either, and the keystore's is deleted below.
		if (!(error instanceof ValueDamaged)) throw error;
	});
	await secureStore.deleteItemAsync(ITEM);
	if ((await readNote(store))?.id === id)
		throw new Error("The sign-out is still noted");
}

/** The deletion under way on this server, whose outcome is not known. */
export async function deletionNote(
	store: KeyValueStore,
	server: string,
): Promise<LeavingNote | null> {
	const note = await readNote(store);
	return note?.deleting && note.server === server ? note : null;
}

/** The sign-out to finish. A deletion counts once its session is gone: only that account could still ask. */
export async function pendingNote(
	store: KeyValueStore,
): Promise<LeavingNote | null> {
	const note = await readNote(store);
	return note?.deleting &&
		(await secureStore.getItemAsync(tokenKey(note.server))) !== null
		? null
		: note;
}
