/**
 * How many keyed hashes (ids and terms) and how many prints a sync works out: a
 * phone with 10,000 records feels each. Upper bounds, by the records it is about
 * and never by all there are.
 */

import { expect, it } from "vitest";
import { headId } from "../src/records";
import { memoryBackend } from "./memory-vault";
import { newWorld, ok, type Phone, p, type World } from "./world";

const PRINT = Buffer.from('[["record"],').toString("hex");
/** What the phones hash while `run` runs. */
async function countIn(w: World, run: () => Promise<unknown>) {
	const { crypto } = w.baseHost;
	const { blake2b } = crypto;
	const count = { keyed: 0, prints: 0 };
	crypto.blake2b = (message, length, key) => {
		if (key) count.keyed++;
		const start = Buffer.from(message.subarray(0, 12)).toString("hex");
		if (start === PRINT) count.prints++;
		return blake2b(message, length, key);
	};
	try {
		await run();
	} finally {
		crypto.blake2b = blake2b;
	}
	return count;
}
const K = 50;
/** The head's own, however many records there are. */
const HEAD = 60;
const spend = (n: number, amount: string) => ({
	title: `T${n}`,
	amount,
	currency: "ARS",
	date: "2026-12-24",
});
async function filled(): Promise<{
	w: World;
	a: Phone;
	b: Phone;
	edit: (amount: string) => Promise<void>;
}> {
	const w = await newWorld(await memoryBackend());
	w.backend.pageSize = 1000;
	const [a, b] = await w.phones(2);
	const ids: string[] = [];
	for (let n = 0; n < K; n++) {
		const { expense } = ok<{ expense: { id: string } }>(
			await a.do("expenses.create", spend(n, "5")),
		);
		ids.push(expense.id);
	}
	const edit = async (amount: string) => {
		for (const [n, id] of ids.entries())
			ok(await a.do("expenses.update", { id, ...spend(n, amount) }));
	};
	return { w, a, b, edit };
}

it("new records, a first pull and a start print nothing, and hash each record twice at most", async () => {
	const { w, a, b } = await filled();
	const sent = await countIn(w, () => a.store.sync());
	expect(sent.prints).toBe(0);
	expect((await countIn(w, () => b.store.sync())).prints).toBe(0);
	const all = (await w.pulled()).filter((r) => r.id !== headId(p, w.keys));
	expect(all.length).toBeGreaterThan(K);

	const first = await countIn(w, () => w.fresh());
	expect(first.prints).toBe(0);
	expect(first.keyed).toBeLessThanOrEqual(2 * all.length + HEAD);
	await b.sync();
	const nothing = await countIn(w, () => b.store.sync());
	expect(nothing.prints).toBe(0);
	expect(nothing.keyed).toBeLessThanOrEqual(HEAD);

	// A start hashes each term once, when the first sum is asked for.
	await b.restart();
	const start = await countIn(w, () => b.store.sync());
	expect(start.prints).toBe(0);
	expect(start.keyed).toBeLessThanOrEqual(all.length + HEAD);
	const again = await countIn(w, () =>
		b.wipeCache().then(() => b.store.sync()),
	);
	expect(again.prints).toBe(0);
	expect(again.keyed).toBeLessThanOrEqual(2 * all.length + HEAD);
});

it("changed records are hashed by their own number", async () => {
	const { w, a, b, edit } = await filled();
	for (const phone of [a, b, a]) await phone.sync();
	await edit("6");
	const sent = await countIn(w, () => a.store.sync());
	const pulled = await countIn(w, () => b.store.sync());
	// The two new terms, the head's id for the place a record is sealed in, the
	// id it is opened under when it is read back, and five ids that the run of
	// its action asks for.
	expect(sent.keyed).toBeLessThanOrEqual(9 * K + HEAD);
	expect(sent.prints).toBeLessThanOrEqual(2 * K);
	expect(pulled.keyed).toBeLessThanOrEqual(2 * K + HEAD);
	expect(pulled.prints).toBeLessThanOrEqual(K);
});

it("a restore prints what it replaced, and searches for nothing", async () => {
	const { w, a, b, edit } = await filled();
	for (const phone of [a, b, a]) await phone.sync();
	const backup = await w.pulled();
	await edit("6");
	for (const phone of [a, b, a]) await phone.sync();
	await w.restore(backup);
	const back = await countIn(w, () => a.store.sync());
	expect(back.prints).toBeLessThanOrEqual(4 * K);
	expect(back.keyed).toBeLessThanOrEqual(6 * backup.length + HEAD);
});

it("a vault in doubt with many damaged records takes three sums, however many there are", async () => {
	const { w, a, b } = await filled();
	for (const phone of [a, b]) await phone.sync();
	const all = (await w.pulled()).filter((r) => r.id !== headId(p, w.keys));
	for (const { id } of all.slice(0, 20))
		await w.backend.damage(id, { nonce: true, raised: true });
	const late = w.phone();
	await late.restart();
	const doubt = await countIn(w, async () => {
		await late.store.sync();
		await late.store.sync();
	});
	expect(doubt.prints).toBe(0);
	expect(doubt.keyed).toBeLessThanOrEqual(8 * all.length + HEAD);
});
