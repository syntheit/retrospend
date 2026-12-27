/** What the random rounds take for a loss, on days written out by hand. */
import { expect, it } from "vitest";
import { memoryBackend } from "./memory-vault";
import { createLineage, createWatch } from "./suites/storm-model";
import { Crash, newWorld, ok, type Phone } from "./world";

const choiceOn = async (phone: Phone) => {
	const [issue] = await phone.issues();
	if (issue?.kind !== "set_aside") throw new Error("Nothing is set aside");
	return issue;
};

/** A transfer a restore took, set aside by a sync that then died, so the phone still has it. */
async function halfwayThere() {
	const w = await newWorld(await memoryBackend());
	const [a] = await w.phones(1);
	const backup = await w.pulled();
	const money = { from: w.id.cash, to: w.id.bank, amount: "6" };
	const { id } = ok<{ id: string }>(await a.do("transfers.create", money));
	await a.sync();
	await a.restart();
	const watch = createWatch(w, createLineage());
	expect(await watch.look(a)).toBeNull();
	await w.restore(backup);
	a.faults.nap = async () => {
		if ((await a.actions.entries("aside:")).length === 0) return;
		a.faults.nap = undefined;
		a.faults.crashIn = 0;
	};
	await expect(a.sync()).rejects.toThrow(Crash);
	await a.restart();
	const isHere = async () =>
		Object.values(await a.rows()).some(({ row }) => row.id === id);
	expect(await isHere()).toBe(true);
	return { w, a, watch, isHere };
}

it("a row the person kept, took back and then discarded while the phone still had it is no loss (seed 50957)", async () => {
	const { w, a, watch, isHere } = await halfwayThere();
	const first = await choiceOn(a);
	const kept = ok<{ undo: string }>(await a.retry(first.id));
	watch.decide(a, first.rows, true);
	const undo = w.action("x", { token: kept.undo });
	ok(await a.store.write({ ...undo, route: ["sync", "undo"] }));
	watch.owesAgain(a, first.rows);
	const second = await choiceOn(a);
	expect(second.id).not.toBe(first.id);
	await a.discard(second.id);
	watch.decide(a, second.rows, false);
	expect(await isHere()).toBe(true);
	expect(await a.sync()).toMatchObject({ status: "ok", issues: 0 });
	expect(await isHere()).toBe(false);
	expect(await watch.look(a)).toBeNull();
});

it("a row that goes while nobody discarded it, or after a whole sync still had it, is a loss", async () => {
	for (const isDiscarded of [false, true]) {
		const { a, watch } = await halfwayThere();
		if (isDiscarded) {
			watch.decide(a, (await choiceOn(a)).rows, false);
			watch.tookIn(a);
		}
		await a.sync();
		expect(await watch.look(a)).toBeNull();
		// The list loses it, as a fault of the phone would.
		for (const [key] of await a.actions.entries("aside:"))
			await a.actions.delete(key);
		await a.restart();
		expect(await watch.look(a)).toContain("lost without a word");
	}
});
