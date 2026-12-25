/** What the stores hold of an account, and what is only on this phone. */
import { expect, it } from "vitest";
import { countUnsent, dropActions } from "../src/action-log";
import { STORED } from "../src/stored-keys";
import { spend } from "./ledger";
import { memoryBackend } from "./memory-vault";
import { newWorld, ok } from "./world";

it("every key the store writes has a mark, and a sign-out leaves only the kept ones", async () => {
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
	await a.actions.set("clock", "the host's own");
	await dropActions(a.actions, { all: false });
	expect(await countUnsent(a.actions)).toBe(0);
	const kept = Object.entries(STORED).flatMap(([name, mark]) =>
		mark === "kept" ? [name] : [],
	);
	expect(await a.actions.keys("")).toEqual(["clock", ...kept].sort());
	await dropActions(a.actions, { all: true });
	expect(await a.actions.keys("")).toEqual(["vault"]);
});

/** Only one of two fits in what the envelope holds. */
const move = (w: Awaited<ReturnType<typeof newWorld>>, id: string) => ({
	id,
	fromEnvelopeId: w.id.food,
	toEnvelopeId: w.id.fun,
	amount: "60",
});
