/** The cache in memory keeps to the contract, and only the holder of the lease writes it. */
import { expect, it } from "vitest";
import { memoryStore } from "../src";
import { createLease, LEASE_MS } from "../src/lease";
import { cacheContract } from "./cache-contract";

cacheContract("memory", async () => {
	let store = memoryStore();
	return {
		open: async () => store,
		clear: async () => {
			store = memoryStore();
		},
	};
});

it("a cache that outlived the durable store is written again, and only by the holder", async () => {
	const cache = memoryStore();
	await cache.commit([["row", "old"]], 1000);
	const durable = memoryStore();
	let at = 0;
	const one = createLease(durable, "one", () => at, cache);
	expect(await one.take()).not.toBeNull();
	await one.cache.commit([["row", "one"]]);
	expect(await cache.entries("")).toEqual([["row", "one"]]);
	// Asleep for longer than its lease, and overtaken.
	at += LEASE_MS + 1;
	const two = createLease(durable, "two", () => at, cache);
	expect(await two.take()).not.toBeNull();
	await two.cache.commit([["row", "two"]]);
	await two.release();
	await expect(one.cache.commit([["row", "late"]])).rejects.toMatchObject({
		name: "LeaseLost",
	});
	expect(await cache.entries("")).toEqual([["row", "two"]]);
});
