import type { Protection } from "@/protection/state";
import { createReadCache } from "./cache";
import { createMemoryStore } from "./store";

// The read cache is a plain file: what a protected account may leave in it.

const setup = () => {
	const store = createMemoryStore();
	const state = { protection: "unprotected" as Protection };
	const cache = createReadCache(
		store,
		"scope",
		undefined,
		{ build: "1", sticky: ["home.later"] },
		async () => state.protection,
	);
	return { store, state, cache };
};

it("keeps no answer for a protected account, and holds them back while it is not known", async () => {
	const { store, state, cache } = setup();
	for (const protection of ["protected", "unknown"] as const) {
		state.protection = protection;
		await cache.write("home", 1, { title: "Bread" });
		expect(await store.keys("")).toEqual([]);
	}
	state.protection = "unprotected";
	await cache.write("home", 1, { title: "Bread" });
	expect((await cache.read("home", 1))?.data).toEqual({ title: "Bread" });
});

it("drops an answer from before protection came on, and leaves it while that is not known", async () => {
	const { store, state, cache } = setup();
	await cache.write("home", 1, { title: "Bread" });
	state.protection = "unknown";
	expect((await cache.read("home", 1))?.data).toEqual({ title: "Bread" });
	state.protection = "protected";
	expect(await cache.read("home", 1)).toBeNull();
	expect(await store.keys("")).toEqual([]);
});

it("keeps the person's own choices either way", async () => {
	const { state, cache } = setup();
	state.protection = "protected";
	await cache.write("home.later", 1, { a: 1 });
	expect((await cache.read("home.later", 1))?.data).toEqual({ a: 1 });
});
