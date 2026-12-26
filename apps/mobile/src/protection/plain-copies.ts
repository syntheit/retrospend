// What this phone may still hold in the clear when an account's protection
// comes on, wherever it was turned on, and the one function that removes it.
// The state's owner calls it (state.ts) each time a run of the app finds the
// account protected; a mark in the store ends that, so a run that was cut
// short goes on at the next start. The outbox is no copy: it holds the only
// one of a write, and goes through the phone's own store from here on.
import { ME_CACHE } from "@/auth/restore";
import { createReadCache, STICKY_CACHE_NAMES } from "@/data/cache";
import { sweepEngineDbs } from "@/data/engine-db/sweep";
import type { AccountStore } from "@/data/store";
import { invalidateReads } from "@/features/read/readLedger";
import { clearRecents } from "@/features/search/recents";
import { sweepExports } from "@/features/settings/security/exportFiles";
import { emptyUrlCache } from "@/lib/url-cache";
import { dismissShown } from "@/push/shown";
import { RetrospendSurfaces } from "../../modules/surfaces";

const markOf = (scope: string) => `protection.cleared:${scope}`;
const running = new Map<string, Promise<void>>();
/** The store of each account that is open in this run of the app. */
const stores = new Map<string, AccountStore>();

async function clear(
	scope: string,
	{ durable, cache }: AccountStore,
): Promise<void> {
	if ((await durable.get(markOf(scope))) !== null) return;
	invalidateReads();
	await createReadCache(cache, scope, undefined, {
		build: "",
		// Who is signed in stays: without it the app does not open offline.
		sticky: [...STICKY_CACHE_NAMES, ME_CACHE.name],
	}).dropAnswers();
	clearRecents();
	await sweepEngineDbs(null);
	RetrospendSurfaces?.clearShared?.();
	// Exported files, picked pictures and the pictures of screens taken for a report.
	sweepExports({ evenInUse: true });
	// Pictures the app showed, and on iOS answers of an older server.
	const emptied = await emptyUrlCache();
	// Their amounts are from before. Last: the system may refuse it.
	await dismissShown();
	if (!emptied) throw new Error("The cache was not emptied");
	await durable.set(markOf(scope), "1");
}

/** Names the store an account's copies are in (lifecycle.ts, for whoever is signed in). */
export function copiesAreIn(scope: string, store: AccountStore): void {
	stores.set(scope, store);
}

/**
 * Resolves once nothing is left. A part that fails is tried again at the next
 * start. An account whose store is not named yet is cleared before its
 * protected store opens, which asks again.
 */
export function clearPlainCopies(scope: string): Promise<void> {
	const store = stores.get(scope);
	if (!store) return Promise.resolve();
	let work = running.get(scope);
	if (!work) {
		work = clear(scope, store)
			.catch((error: Error) =>
				console.warn("Plain copies were not all removed", error?.name),
			)
			.finally(() => running.delete(scope));
		running.set(scope, work);
	}
	return work;
}

/** Protection was turned off on this phone: the next time it comes on starts over. */
export async function forgetCleared(scope: string): Promise<void> {
	await stores.get(scope)?.durable.delete(markOf(scope));
}
