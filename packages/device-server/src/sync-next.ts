/**
 * UNTIL SYNC'S NEXT COMMIT IS MERGED: the interfaces agreed with
 * packages/device-sync that its index does not export yet. Then this file goes,
 * with its line in package.json, and its importers take the names from there.
 */
import type { CacheStore as CacheStoreNow } from "@retrospend/device-sync/types";

export { LeaseLost } from "../../device-sync/src/stored-keys";

export interface CacheStore extends Pick<CacheStoreNow, "entries"> {
	/**
	 * All of the entries or none; null deletes. `turn` is the lease's, of the
	 * opener that writes. The store keeps the highest one it has seen, and reads,
	 * compares and writes in one step: a lower turn writes nothing and rejects
	 * with LeaseLost. The kept turn is never among `entries`, and a cache made
	 * anew has none.
	 */
	commit(
		entries: Iterable<[key: string, value: string | null]>,
		turn: number,
	): Promise<void>;
}
