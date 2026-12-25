/** Two openers of one durable store, with one asleep between a look and a write. */
import { expect, it } from "vitest";
import { type Entry, KEEP_SENT_MS, openActionLog } from "../src/action-log";
import { memoryStore } from "../src/memory";
import { LeaseLost, openStored } from "../src/stored-keys";
import type { FullRow } from "../src/types";

let names = 0;
const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const open = (store: ReturnType<typeof memoryStore>, now = NOW) =>
	openActionLog(
		store,
		() => now,
		() => `name-${++names}`,
	);
const write = (key: string): Omit<Entry, "n"> => ({
	action: { key, route: ["expenses", "create"], input: {}, at: "", seed: "" },
	zone: "UTC",
	outcome: { ok: true, value: null },
});
const rates = (value: string): FullRow[] => [
	{ table: "ExchangeRate", id: "r", row: { id: "r", rate: value } },
];

it("an opener that slept never puts its old state over what another one wrote since", async () => {
	const store = memoryStore();
	const [slow, quick] = [openStored(store), openStored(store)];
	await slow.put("vault", undefined, { mark: 1 });
	expect(await quick.read("vault")).toEqual({ mark: 1 });
	await quick.put("vault", undefined, { mark: 2 });
	await expect(slow.put("vault", undefined, { mark: 1.5 })).rejects.toThrow(
		LeaseLost,
	);
	expect(await quick.read("vault")).toEqual({ mark: 2 });
	// Once it has read what is there, it may go on.
	await slow.read("vault");
	await slow.put("vault", undefined, { mark: 3 });
	expect(await quick.read("vault")).toEqual({ mark: 3 });
});

it("a write that gets in while other rates are put in use keeps the rates it was priced with", async () => {
	const store = memoryStore();
	const task = await open(store);
	expect(await task.useOther(rates("1000"))).toBe("used");
	const app = await open(store);
	const { swap } = store;
	store.swap = async (key, from, to) => {
		// The task has looked, and found nothing pending.
		if (key.startsWith("action:") && to.includes('"rates"')) {
			store.swap = swap;
			expect(await app.add(write("taxi"))).toBe(true);
		}
		return swap(key, from, to);
	};
	expect(await task.useOther(rates("1600"))).toBe("wait");
	for (const log of [task, app, await open(store)]) {
		await log.catchUp();
		expect(log.rates()?.rows).toEqual(rates("1000"));
		expect(log.pending().map((e) => e.action.key)).toEqual(["taxi"]);
	}
	expect(await store.keys("rates:")).toHaveLength(1);
});

it("a write that comes after other rates are in use has to be run again on them", async () => {
	const store = memoryStore();
	const task = await open(store);
	await task.useOther(rates("1000"));
	const app = await open(store);
	await task.useOther(rates("1600"));
	expect(await app.add(write("taxi"))).toBe(false);
	expect(app.rates()?.rows).toEqual(rates("1600"));
	expect(await app.add(write("taxi"))).toBe(true);
});

it("cleaning up after a month keeps the count and the rates in use, so another opener still finds what is added", async () => {
	const store = memoryStore();
	const app = await open(store);
	await app.useOther(rates("1000"));
	for (const key of ["taxi", "tea"]) await app.add(write(key));
	const settles = ["taxi", "tea"].map((key) => ({
		key,
		outcome: { ok: true as const, value: null },
	}));
	await app.settle({ id: "", base: 1, wrote: {}, settles, undo: [] }, NOW);
	const later = NOW + KEEP_SENT_MS + 1;
	// Twice: the second one only has what the first one left.
	await open(store, later);
	const task = await open(store, later);
	expect(task.rates()?.rows).toEqual(rates("1000"));
	expect(await store.keys("action:")).toHaveLength(2);
	expect(await task.add(write("pie"))).toBe(true);
	await app.catchUp();
	expect(app.pending().map((e) => e.action.key)).toEqual(["pie"]);
});

it("closing an action that says nothing leaves a refusal of it, which is all there is once protection is off", async () => {
	const store = memoryStore();
	const log = await open(store);
	await log.add(write("taxi"));
	const { action } = write("taxi");
	const error = { code: "invalid", status: 400 };
	await log.list({ id: "taxi", kind: "refused", action, error });
	// Not for the list of a protected account: it runs again there.
	expect(log.listed()).toEqual([]);
	// As send-on.ts does after a run that stopped between the two.
	const settles = [{ key: "taxi" }];
	await log.settle({ id: "", base: 0, wrote: {}, settles, undo: [] }, NOW);
	for (const one of [log, await open(store)]) {
		expect(one.pending()).toEqual([]);
		expect(one.issues.get("taxi")).toMatchObject({ kind: "refused", error });
	}
});
