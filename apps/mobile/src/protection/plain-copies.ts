// What this phone may still hold in the clear when an account's protection
// comes on, wherever it was turned on, and the one function that removes it.
// The state's owner calls it (state.ts) each time a run of the app finds the
// account protected; a mark in the store ends that, so a run that was cut
// short goes on at the next start. The outbox is no copy: it holds the only
// one of a write, and goes through the phone's own store from here on.
import { createReadCache, STICKY_CACHE_NAMES } from "@/data/cache";
import { sweepEngineDbs } from "@/data/engine-db/sweep";
import { createSqliteStore } from "@/data/sqlite-store";
import { invalidateReads } from "@/features/read/readLedger";
import { clearRecents } from "@/features/search/recents";
import { sweepExports } from "@/features/settings/security/exportFiles";
import { RetrospendSurfaces } from "../../modules/surfaces";

const markOf = (scope: string) => `protection.cleared:${scope}`;
const running = new Map<string, Promise<void>>();

async function clear(scope: string): Promise<void> {
	const store = createSqliteStore();
	if ((await store.get(markOf(scope))) !== null) return;
	invalidateReads();
	await createReadCache(store, scope, undefined, {
		build: "",
		sticky: STICKY_CACHE_NAMES,
	}).dropAnswers();
	clearRecents();
	// The old engine's file is also where the protected store keeps its cache.
	await sweepEngineDbs(null);
	RetrospendSurfaces?.clearShared?.();
	// Exported files, and the pictures of screens taken for a report.
	sweepExports();
	await store.set(markOf(scope), "1");
}

/** Resolves once nothing is left. A part that fails is tried again at the next start. */
export function clearPlainCopies(scope: string): Promise<void> {
	let work = running.get(scope);
	if (!work) {
		work = clear(scope)
			.catch((error: Error) =>
				console.warn("Plain copies were not all removed", error?.name),
			)
			.finally(() => running.delete(scope));
		running.set(scope, work);
	}
	return work;
}

/** Protection was turned off on this phone: the next time it comes on starts over. */
export const forgetCleared = (scope: string): Promise<void> =>
	createSqliteStore().delete(markOf(scope));
