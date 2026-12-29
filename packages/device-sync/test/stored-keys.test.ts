/** What the stores hold of an account, and what is only on this phone. */
import { expect, it } from "vitest";
import { countUnsent } from "../src/action-log";
import { LeaseLost, openStored, STORED } from "../src/stored-keys";
import { spend } from "./ledger";
import { memoryBackend } from "./memory-vault";
import { newWorld, ok } from "./world";

it("every key the store writes has a mark", async () => {
	const w = await newWorld(await memoryBackend());
	const [a, b] = await w.phones(2);
	const backup = await w.pulled();
	const seen = new Set<string>();
	a.faults.nap = async () => {
		for (const [key] of await a.actions.entries(""))
			seen.add(key.split(":")[0] as string);
	};
	ok(await a.do("expenses.create", spend(w, "Taxi", "100")));
	ok(await a.do("expenses.delete", { params: { id: w.id.lunch } }));
	await a.store.notes.set("link", { waiting: true });
	await a.sync();
	ok(await b.do("budget.move", move(w, "b")));
	await w.restore(backup);
	await b.sync();
	ok(await a.do("budget.move", move(w, "a")));
	await a.sync();
	await a.faults.nap();
	// Everything there is was written, and nothing else.
	expect([...seen].sort()).toEqual(Object.keys(STORED).sort());

	expect(await a.store.notes.all()).toEqual([["link", { waiting: true }]]);
	expect(await countUnsent(a.actions)).toBeGreaterThan(1);
});

it("an entry that another opener deleted can be written again once all were read", async () => {
	const texts = new Map<string, string>();
	const store = openStored({
		get: async (key: string) => texts.get(key) ?? null,
		keys: async () => [...texts.keys()],
		swap: async (key: string, from: string | null, to: string) => {
			if ((texts.get(key) ?? null) !== from) return false;
			texts.set(key, to);
			return true;
		},
	} as never);
	await store.put("aside", "a", { n: 1 });
	await store.put("aside", "b", { n: 1 });
	texts.delete("aside:a");
	// Until it looks again it does not know, and must not write over what it finds.
	await expect(store.put("aside", "a", { n: 2 })).rejects.toThrow(LeaseLost);
	expect(await store.all("aside")).toEqual([["b", { n: 1 }]]);
	await store.put("aside", "a", { n: 2 });
	texts.set("aside:b", "other");
	await expect(store.put("aside", "b", { n: 2 })).rejects.toThrow(LeaseLost);
});

/** Only one of two fits in what the envelope holds. */
const move = (w: Awaited<ReturnType<typeof newWorld>>, id: string) => ({
	id,
	fromEnvelopeId: w.id.food,
	toEnvelopeId: w.id.fun,
	amount: "60",
});
