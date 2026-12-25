/**
 * UNTIL SYNC'S NEXT COMMIT IS MERGED: the interfaces agreed with
 * packages/device-sync that its index does not export yet. Then this file goes,
 * with its line in package.json, and its importers take the names from there.
 */
import type {
	CacheStore as CacheStoreNow,
	Discarding as DiscardingNow,
	Issue as IssueNow,
} from "@retrospend/device-sync/types";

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

/** An account whose balance nobody can vouch for after a restore. The person looks, and corrects it or says it is right. */
export interface CheckBalance {
	id: string;
	kind: "check_balance";
	account: { id: string; name: string };
	/** The personal budget, when the account is part of it or has counted units: the money there may be out of date as well. */
	budget: { id: string; name: string } | null;
	discarding: "confirms";
}
export type Issue = IssueNow | CheckBalance;
/** `confirms`: the person says that what is there is right. */
export type Discarding = DiscardingNow | "confirms";
