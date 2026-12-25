/**
 * What every CacheStore keeps to: the one in memory here, and the one the app
 * keeps the rows in. An opener may fall asleep inside a write and wake after
 * another one went on; its old rows must never land on the newer ones.
 */
import { expect, it } from "vitest";
import { LeaseLost } from "../src";
import type { CacheStore } from "../src/types";

/** One stored cache: `open` gives a store over it as a new start of the app would, `clear` empties it as the system does. */
export interface StoredCache {
	open(): Promise<CacheStore>;
	clear(): Promise<void>;
}

export function cacheContract(name: string, make: () => Promise<StoredCache>) {
	const all = async (cache: CacheStore) =>
		Object.fromEntries(await cache.entries(""));

	it(`${name}: a commit is all of its entries or none, and null deletes`, async () => {
		const cache = await (await make()).open();
		await cache.commit(
			[
				["a:1", "one"],
				["a:2", "two"],
				["b:1", "three"],
			],
			1,
		);
		await cache.commit(new Map([["a:1", null]]), 1);
		expect(await cache.entries("a:")).toEqual([["a:2", "two"]]);
		expect(await all(cache)).toEqual({ "a:2": "two", "b:1": "three" });
	});

	it(`${name}: a commit with a lower turn writes nothing and rejects; the same or a higher one lands`, async () => {
		const cache = await (await make()).open();
		await cache.commit([["row", "first"]], 5);
		await cache.commit([["row", "same turn"]], 5);
		const late = cache.commit(
			[
				["row", "late"],
				["other", "late"],
			],
			4,
		);
		await expect(late).rejects.toBeInstanceOf(LeaseLost);
		expect(await all(cache)).toEqual({ row: "same turn" });
		await cache.commit([["row", "higher"]], 9);
		await expect(cache.commit([["row", null]], 8)).rejects.toBeInstanceOf(
			LeaseLost,
		);
		expect(await all(cache)).toEqual({ row: "higher" });
		// Also with nothing to write.
		await cache.commit([], 12);
		await expect(cache.commit([["row", "late"]], 11)).rejects.toBeInstanceOf(
			LeaseLost,
		);
	});

	it(`${name}: two commits at once end as the higher turn has it`, async () => {
		const stored = await make();
		const [a, b] = [await stored.open(), await stored.open()];
		await Promise.allSettled([
			a.commit([["row", "low"]], 2),
			b.commit([["row", "high"]], 3),
		]);
		expect(await all(a)).toEqual({ row: "high" });
	});

	it(`${name}: the kept turn outlives a restart and is never handed out; a cleared cache takes the first one it is given`, async () => {
		const stored = await make();
		await (await stored.open()).commit([["row", "one"]], 7);
		const again = await stored.open();
		expect(await again.entries("")).toEqual([["row", "one"]]);
		await expect(again.commit([["row", "late"]], 6)).rejects.toBeInstanceOf(
			LeaseLost,
		);
		await stored.clear();
		const cleared = await stored.open();
		expect(await cleared.entries("")).toEqual([]);
		await cleared.commit([["row", "new"]], 2);
		expect(await all(cleared)).toEqual({ row: "new" });
	});
}
