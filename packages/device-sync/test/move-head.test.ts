import { describe, expect, it } from "vitest";
import { newPeriod, uploadAll } from "../src";
import { moveHead } from "../src/move-head";
import { headId, openWire, sealWrite } from "../src/records";
import type { Host, Keys } from "../src/types";
import { memoryBackend } from "./memory-vault";
import { newWorld, p } from "./world";

// A head that is moved: another version, the same words. What the server does
// with a commit for the old version is its own (protection-lost-answer.pg.test.ts).

async function phone() {
	const { vault } = await memoryBackend();
	const world = await newWorld(await memoryBackend());
	const keys = world.keys as Keys;
	const id = headId(p, keys);
	const host = {
		crypto: p,
		keys: () => keys,
		sleep: async () => undefined,
		vault,
	} as unknown as Host;
	const head = async () => {
		const { records } = await vault.changes({});
		return records.find((r) => r.id === id);
	};
	const put = (base: number, words: object) =>
		vault.writes({ writes: [sealWrite(p, keys, id, base, words as never)] });
	return { host, vault, keys, head, put };
}

it("says the same at the next version", async () => {
	const { host, keys, head, put } = await phone();
	const words = { period: "p1", phones: {}, sum: "s" };
	await put(0, words);
	await moveHead(host, 1);
	const now = await head();
	expect(now?.version).toBe(2);
	expect(now && openWire(p, keys, now)).toEqual({ payload: words });
	// It stands at another one already.
	await moveHead(host, 1);
	expect((await head())?.version).toBe(2);
	// Nobody knows which one it has to leave.
	await moveHead(host, undefined);
	expect((await head())?.version).toBe(3);
});

it("makes one where the vault is gone, never at the version it has to leave", async () => {
	const { host, head } = await phone();
	await moveHead(host, 1);
	expect((await head())?.version).toBe(2);
	const other = await phone();
	await moveHead(other.host, 7);
	expect((await other.head())?.version).toBe(1);
});

it("looks again when somebody else wrote it meanwhile", async () => {
	const { host, vault, head, put } = await phone();
	await put(0, { period: "p1", phones: {} });
	let isFirst = true;
	const writes: typeof vault.writes = async (batch) => {
		if (isFirst) {
			isFirst = false;
			await put(1, { period: "p2", phones: {} });
		}
		return vault.writes(batch);
	};
	await moveHead({ ...host, vault: { ...vault, writes } } as Host, 1);
	expect((await head())?.version).toBe(2);
});

it("leaves a head it cannot read, and does nothing without the keys", async () => {
	const { host, vault, keys, head, put } = await phone();
	await put(0, { period: "p1", phones: {} });
	const stranger = { ...keys, find: () => undefined };
	await expect(
		moveHead({ ...host, keys: () => stranger } as Host, 1),
	).rejects.toThrow("cannot be read");
	await expect(
		moveHead({ ...host, keys: () => null } as Host, 1),
	).rejects.toThrow("locked");
	expect((await head())?.version).toBe(1);
	expect((await vault.changes({})).records).toHaveLength(1);
});

describe("a head made where the server showed none", () => {
	/** The account, with a server that hid its vault while the head was moved. */
	async function hidden() {
		const w = await newWorld(await memoryBackend());
		const id = headId(p, w.keys);
		const real = await w.pulled();
		const version = real.find((r) => r.id === id)?.version;
		await w.restore([]);
		await moveHead(w.baseHost as Host, version);
		const [alone] = await w.pulled();
		return { w, id, real, alone };
	}

	it("alone never passes for a whole vault: a new phone says that records are held back", async () => {
		const { w, id, alone } = await hidden();
		expect(alone?.id).toBe(id);
		const fresh = w.phone();
		await fresh.restart();
		// As for any record that is held back (P57): the sync ends, and says so.
		const held = [{ id, kind: "withheld", discarding: "refused" }];
		expect(await fresh.sync()).toMatchObject({ issues: 1 });
		expect(await fresh.issues()).toEqual(held);
		await fresh.restart();
		await fresh.sync();
		expect(await fresh.issues()).toEqual(held);
	});

	it("does not hold up the next turn-on, from this phone or another", async () => {
		const { w } = await hidden();
		await uploadAll(w.baseHost, w.rows, { period: newPeriod(p) });
		const fresh = w.phone();
		await fresh.restart();
		expect(await fresh.sync()).toMatchObject({ status: "ok", issues: 0 });
		expect(await fresh.read("expenses.get", { id: w.id.lunch })).toMatchObject({
			title: "Lunch",
		});
	});
});
