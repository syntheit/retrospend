// Where a protected account's confirmed rows are in its cache file: they can be
// pulled again. The app and a background task both write them, and the one
// whose turn is over must not: a late write would leave an old account beside
// newer transactions.
import { LeaseLost } from "@retrospend/device-sync";
import type { CacheStore } from "@retrospend/device-sync/types";
import type { KeyValueStore } from "@/data/store";

const rowsAt = (scope: string) => `protectedRows:${scope}:`;
/** Beside the rows, so a look at them never shows it. */
const turnAt = (scope: string) => `protectedTurn:${scope}`;

/** `scope`: `accountScope` of the account. */
export function cachePart(
	store: Pick<KeyValueStore, "entries" | "commitInTurn">,
	scope: string,
): CacheStore {
	const prefix = rowsAt(scope);
	return {
		entries: async (under) =>
			(await store.entries(prefix + under)).map(([key, value]) => [
				key.slice(prefix.length),
				value,
			]),
		async commit(entries, turn) {
			const rows = [...entries].map(([key, value]): [string, string | null] => [
				prefix + key,
				value,
			]);
			if (!(await store.commitInTurn(rows, turnAt(scope), turn)))
				throw new LeaseLost();
		},
	};
}

/** Drops the rows, whoever is writing. The kept turn stays, so one that wakes up later is still refused. */
export async function clearCachePart(
	store: Pick<KeyValueStore, "keys" | "commit">,
	scope: string,
): Promise<void> {
	const keys = await store.keys(rowsAt(scope));
	await store.commit(keys.map((key): [string, null] => [key, null]));
}
