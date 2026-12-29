/**
 * The seal of the head a phone holds, which a commit that switches protection
 * names: always the one of the record the server gave, in every state the head can
 * be in here. The world looks at it after each sync of every suite too.
 */
import { expect, it } from "vitest";
import { confirmedIn, remainingIn } from "../../src";
import { headId, openWire, sealOf, sealWrite } from "../../src/records";
import { type NewWorld, ok, type Phone, p, type World } from "../world";

const headIn = (w: World) => headId(p, w.keys);
const headOn = async (w: World) => {
	const wire = (await w.pulled()).find(({ id }) => id === headIn(w));
	return { id: wire?.id, version: wire?.version, seal: wire && sealOf(wire) };
};
const held = async (w: World, phone: Phone) =>
	(await remainingIn(w.baseHost, phone.cache())).head;
const rename = async (w: World, phone: Phone, name: string) => {
	ok(await phone.do("categories.update", { id: w.id.red, name }));
	await phone.sync();
};

export function sealSuite(newWorld: NewWorld) {
	it("is the server's after a first pull, an upload of its own, and one of another phone", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const seals = new Set<unknown>();
		for (const phone of [a, a, b]) {
			const now = await headOn(w);
			expect(now.seal).toMatch(/^[A-Za-z0-9_-]{32}$/);
			await a.sync();
			expect((await confirmedIn(w.baseHost, a.cache())).head).toEqual(now);
			expect(await held(w, a)).toEqual(now);
			seals.add(now.seal);
			await rename(w, phone, `n${seals.size}`);
		}
		expect(seals.size).toBe(3);
	});

	it.each([
		["damaged", undefined],
		["damaged and raised", { raised: true }],
		["under a key nobody has", { key: true }],
	] as const)("of a head that is %s it is still told", async (_, how) => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		await w.backend.damage(headIn(w), how);
		for (const phone of [a, await w.fresh()]) {
			for (let n = 0; n < 2; n++) await phone.sync();
			expect(await held(w, phone)).toEqual(await headOn(w));
		}
	});

	it("is the one of the head there is now, when a restored server uses its version again, or an older one is taken over", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		await rename(w, a, "one");
		const before = await held(w, a);
		await w.restore(backup);
		await b.sync();
		await rename(w, b, "two");
		expect((await held(w, b)).version).toBe(before.version);
		for (let n = 0; n < 3; n++) await a.sync();
		expect(await held(w, a)).toEqual(await headOn(w));
		expect((await held(w, a)).seal).not.toBe(before.seal);

		await w.restore(backup);
		for (let n = 0; n < 3; n++) await a.sync();
		expect(await held(w, a)).toEqual(await headOn(w));
	});

	it("is the one of the newest head while this phone still has to say what an older copy of it lacks", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const head = headIn(w);
		await rename(w, b, "one");
		await w.backend.damage(head);
		for (let n = 0; n < 2; n++) await a.sync();
		await a.discard(head);
		await a.sync();
		// It knows what the head that went lacked, and can't send it yet.
		b.faults.writes = async () => {
			throw new Error("offline");
		};
		await b.sync();
		expect(await held(w, b)).toEqual(await headOn(w));
		await rename(w, a, "two");
		await b.sync();
		expect(await held(w, b)).toEqual(await headOn(w));
		b.faults.writes = undefined;
		await b.sync();
		expect(await held(w, b)).toEqual(await headOn(w));
		expect(await b.store.period.owed()).toEqual([]);
	});

	it("is the server's also when that has another head under the version and the name of this phone's own upload", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const head = headIn(w);
		a.faults.writes = async ({ writes }) => {
			a.faults.writes = undefined;
			await w.vault.writes({
				writes: writes.map((write) => {
					if (write.id !== head) return write;
					const opened = openWire(p, w.keys, {
						...write,
						version: write.baseVersion + 1,
						deletedAt: null,
					});
					if (!("payload" in opened)) throw new Error("Not opened");
					const other = { ...opened.payload, more: "words" };
					return sealWrite(p, w.keys, head, write.baseVersion, other);
				}),
			});
		};
		await rename(w, a, "one");
		await a.sync();
		expect(await held(w, a)).toEqual(await headOn(w));
	});

	it("goes with a head that is gone, and with one that says nothing", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const { changes } = w.vault;
		const head = headIn(w);
		a.faults.changes = async (q) => {
			const page = await changes(q);
			const records = page.records.map((r) =>
				r.id === head ? { ...r, ciphertext: null } : r,
			);
			return { ...page, records };
		};
		await rename(w, await w.fresh(), "one");
		for (let n = 0; n < 2; n++) await a.sync();
		expect(await held(w, a)).toMatchObject({ version: 2, seal: "" });
	});
}
