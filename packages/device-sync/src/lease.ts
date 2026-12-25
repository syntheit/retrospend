// Who may sync. The app and a background task can open the same stores at once;
// both may add actions, but only the one that holds the lease pulls, uploads or
// settles. It runs out by itself, so an opener that died does not block the
// others for long.
import { LeaseLost, storedKey } from "./stored-keys";
import type { CacheStore, DurableStore } from "./types";

const KEY = storedKey("lease");
/** Longer than any step between two renewals; a slow upload may outlive it, and is then given up. */
export const LEASE_MS = 30_000;

/** A cache whose writes carry the turn by themselves. */
export interface LeasedCache extends Pick<CacheStore, "entries"> {
	commit(entries: Iterable<[key: string, value: string | null]>): Promise<void>;
}

/** For a look at what is stored, without a lease. */
export const onlyRead = ({
	entries,
}: Pick<CacheStore, "entries">): LeasedCache => ({
	entries,
	commit: async () => {
		throw new LeaseLost();
	},
});

interface Lease {
	owner: string;
	until: number;
	/** Counts every change, so a lease taken and given back in between shows. */
	turn: number;
}

export function createLease(
	store: Pick<DurableStore, "get" | "swap">,
	owner: string,
	now: () => number,
	cache: CacheStore,
) {
	/** The lease as this opener last saw it: another one wrote since if it is not that. */
	let seen: string | null | undefined;

	/**
	 * Whether another opener has it now. One that ends later than any lease can
	 * was taken while the clock was wrong, by an opener that is gone or renews it
	 * within a moment.
	 */
	const isOthers = (text: string | null): boolean => {
		if (text === null) return false;
		const { owner: holder, until } = JSON.parse(text) as Lease;
		return holder !== owner && until > now() && until <= now() + LEASE_MS;
	};

	const turnIn = (text: string | null | undefined) =>
		text ? (JSON.parse(text) as Lease).turn : 0;

	async function write(
		from: string | null,
		until: number,
		turn = turnIn(from) + 1,
	): Promise<boolean> {
		const next = JSON.stringify({ owner, until, turn } satisfies Lease);
		if (!(await store.swap(KEY, from, next))) return false;
		seen = next;
		return true;
	}

	/**
	 * Writes the cache with the number of this turn. Refused while the lease is
	 * still this opener's, nobody has overtaken it: the cache has outlived the
	 * durable store, and the count goes on past it.
	 */
	async function commit(entries: [string, string | null][]): Promise<void> {
		for (;;)
			try {
				return await cache.commit(entries, turnIn(seen));
			} catch (error) {
				if (!(error instanceof LeaseLost)) throw error;
				const past = turnIn(seen) * 2 + 1;
				if (!seen || !(await write(seen, now() + LEASE_MS, past))) throw error;
			}
	}

	return {
		/** The cache as only the holder of the lease may write it. */
		cache: {
			entries: (prefix) => cache.entries(prefix),
			commit: (entries) => commit([...entries]),
		} satisfies LeasedCache as LeasedCache,
		/**
		 * Takes the lease when it is free. `fresh` is true when nobody else had it
		 * since this opener last looked, so what it holds in memory is current.
		 */
		async take(): Promise<{ fresh: boolean } | null> {
			const text = await store.get(KEY);
			if (isOthers(text)) return null;
			const fresh = text === seen;
			return (await write(text, now() + LEASE_MS)) ? { fresh } : null;
		},
		/** Before each step that changes a store. */
		async renew(): Promise<void> {
			if (!seen || !(await write(seen, now() + LEASE_MS)))
				throw new LeaseLost();
		},
		async release(): Promise<void> {
			if (seen) await write(seen, 0);
		},
		/**
		 * Whether another opener is done with the stores since this one last
		 * looked. While one is at work, what is in memory stays as it is: old, and
		 * whole.
		 */
		async othersWrote(): Promise<boolean> {
			const text = await store.get(KEY);
			if (text === seen) return false;
			if (isOthers(text)) return false;
			seen = text;
			return true;
		},
	};
}
