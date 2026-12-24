import type { Me } from "@retrospend/api-contract";
import type { ReadCache } from "@/data/cache";
import type { Outbox } from "@/data/outbox";
import {
	checkStore,
	forgetPlainStore,
	screenChoices,
	wipeStore,
} from "@/data/sqlite-store";
import { FIRST_RUN_KEY, type KeyValueStore, SIGNING_OUT } from "@/data/store";
import { keySlot } from "@/protection/key-holder";
import { forgetServerPush } from "@/push/control";
import type { AuthApi } from "./auth-api";
import { clearAll } from "./clearAll";
import { startFresh } from "./first-run";
import { ME_CACHE } from "./restore";
import type { TokenStore } from "./token-store";

export interface SignOutDeps {
	store: KeyValueStore;
	baseUrl: string;
	/** Null when the profile never loaded, above all while the store could not be opened. */
	meId: string | null;
	localOf: (meId: string) => { cache: ReadCache; outbox: Outbox };
	tokens: TokenStore;
	profileCache: ReadCache;
	authApi: AuthApi;
	/** The screens leave the account: everything but the keys has been asked to go. */
	left: () => void;
}

/**
 * Drops what a session leaves on the phone; whatever fails to go, the rest
 * goes. `discard` is a person's yes to losing unsent changes: then the queue
 * goes too, with the whole store when it cannot be opened or cannot say whose
 * the queue is. False when something is left: the next start finishes it.
 */
export async function clearSignedOut(
	deps: SignOutDeps,
	discard: boolean,
): Promise<boolean> {
	const { store, baseUrl, meId, tokens, profileCache, authApi } = deps;
	const nameOf = async () =>
		meId ??
		(await profileCache.read<Me>(ME_CACHE.name, ME_CACHE.schema))?.data.id;
	const dropQueue = async () => {
		await checkStore();
		const id = await nameOf();
		if (!id) throw new Error("Nobody can say whose changes these are");
		const { cache, outbox } = deps.localOf(id);
		await outbox.clear();
		await cache.clear();
	};
	// First: a start that finds this finishes what is below.
	const noted = store.set(FIRST_RUN_KEY, SIGNING_OUT);
	let queueDone = await clearAll([discard ? noted.then(dropQueue) : noted]);
	if (discard && !queueDone) queueDone = await clearAll([wipeStore()]);
	const restGone = await clearAll([
		// Also when the profile never loaded: no push state outlives it.
		forgetServerPush(store, baseUrl, meId),
		tokens.clear(),
		profileCache.clear(),
		meId && deps.localOf(meId).cache.clear(),
		authApi.clearLocal(),
		// The searches, the last settle method and the People tab.
		screenChoices.clear(),
		// The file an earlier build kept may still hold this account's data.
		forgetPlainStore(),
	]);
	deps.left();
	// Every key goes, even one whose set the server lost: the person asked.
	const keysGone = await clearAll([keySlot.wipe(null)]);
	// A note that could not be made leaves nothing behind by itself.
	const done = (queueDone || !discard) && restGone && keysGone;
	if (done) await clearAll([startFresh(store)]);
	return done;
}
