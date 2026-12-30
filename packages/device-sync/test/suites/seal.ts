/**
 * The seal of a record a phone holds: always the one of the record the server
 * gave, in every state it can be in here. The checksum counts them, and a commit
 * that switches protection names the head's. A copy that is not the server's
 * version says beside it which sealing it is from. The world looks at all of it
 * after each sync of every suite (world.ts, `requireTrueSeals`).
 */
import { expect, it } from "vitest";
import { confirmedIn, remainingIn } from "../../src";
import { openHeld } from "../../src/held";
import { onlyRead } from "../../src/lease";
import {
	headId,
	openWire,
	recordId,
	sealHead,
	sealOf,
} from "../../src/records";
import { spend } from "../ledger";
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
		// Under another name than the head this phone holds.
		["damaged in its nonce", { nonce: true }],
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
		// It closed the gap, and the mark that nobody vouched for the contents stays.
		expect(await b.store.period.owed()).toEqual([head]);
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
					w.strange.add("more");
					const other = { ...opened.payload, more: "words" };
					return sealHead(p, w.keys, write.baseVersion, other);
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

	it("of every record there is, also of one that nobody can read any more: that one says which sealing this phone's copy is from", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const heldOn = async () => (await openHeld(onlyRead(a.cache()))).records;
		const namesOf = async () =>
			new Map((await w.pulled()).map((wire) => [wire.id, sealOf(wire)]));
		const names = await namesOf();
		expect(names.size).toBeGreaterThan(5);
		for (const [id, { seal, own }] of await heldOn())
			expect([id, seal.name, own]).toEqual([id, names.get(id), null]);

		a.faults.writes = async () => {
			throw new Error("offline");
		};
		const red = [...names.keys()].find((id) => id !== headIn(w)) as string;
		await w.backend.damage(red, { raised: true });
		for (let n = 0; n < 2; n++) await a.sync();
		const one = (await heldOn()).get(red);
		expect(one).toMatchObject({ v: 1, s: 2, seal: { seen: [] } });
		expect(one?.own?.name).toBe(names.get(red));
		expect(one?.own?.seen).toEqual([expect.stringMatching(/^1:.{8}$/)]);
	});

	it("of this phone's own upload that it never pulled: its copy is from what it sent, whether that or a later version can't be read", async () => {
		for (const isLater of [false, true]) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const id = recordId(p, w.keys, "Category", w.id.red);
			let sent = "";
			a.faults.writes = async (batch) => {
				a.faults.writes = undefined;
				await w.vault.writes(batch);
				const mine = batch.writes.find((write) => write.id === id);
				sent = mine ? sealOf(mine) : "";
				throw new Error("the connection dropped");
			};
			await rename(w, a, "one");
			if (isLater) {
				await b.sync();
				await rename(w, b, "two");
			}
			await w.backend.damage(id);
			a.faults.writes = async () => {
				throw new Error("offline");
			};
			for (let n = 0; n < 2; n++) await a.sync();
			const { records } = await openHeld(onlyRead(a.cache()));
			const wire = (await w.pulled()).find((r) => r.id === id);
			expect(sent).toBeTruthy();
			expect(records.get(id)).toMatchObject({
				...{ v: 2, s: isLater ? 3 : 2, p: { row: { name: "one" } } },
				seal: { name: wire && sealOf(wire) },
				own: {
					name: sent,
					seen: [expect.stringMatching(/^2:/), expect.stringMatching(/^1:/)],
				},
			});
		}
	});

	it("of a leg of this phone's own upload that it never pulled, while that waits for its entry to go back", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const { expense } = ok<{ expense: { id: string } }>(
			await a.do("expenses.create", spend(w, "Taxi", "100")),
		);
		const sent = new Map<string, string>();
		a.faults.writes = async (batch) => {
			a.faults.writes = undefined;
			await w.vault.writes(batch);
			for (const write of batch.writes) sent.set(write.id, sealOf(write));
			throw new Error("the connection dropped");
		};
		await a.sync();
		await b.sync();
		const [leg = ""] =
			Object.entries(await b.rows()).find(
				([, r]) => r.row.expenseId === expense.id,
			) ?? [];
		ok(await b.do("expenses.delete", { params: { id: expense.id } }));
		await b.sync();
		// Nobody can read what became of the entry, so A's copies go back.
		await w.backend.damage(recordId(p, w.keys, "Expense", expense.id));
		a.faults.writes = async () => {
			throw new Error("offline");
		};
		for (let n = 0; n < 2; n++) await a.sync();
		const { records } = await openHeld(onlyRead(a.cache()));
		expect(sent.get(leg)).toBeTruthy();
		expect(records.get(leg)?.had).toMatchObject({
			v: 1,
			own: { name: sent.get(leg), seen: [expect.stringMatching(/^1:/)] },
		});
	});

	it("of a deletion that goes back over a record somebody gave up after a restore", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const id = recordId(p, w.keys, "Expense", w.id.lunch);
		const nameNow = async () => {
			const wire = (await w.pulled()).find((r) => r.id === id);
			return wire && sealOf(wire);
		};
		const backup = await w.pulled();
		ok(await a.do("expenses.delete", { params: { id: w.id.lunch } }));
		await a.sync();
		const deletion = await nameNow();
		await w.restore(backup);
		await w.backend.damage(id);
		const late = await w.fresh();
		await late.discard(id);
		await late.sync();
		a.faults.writes = async () => {
			throw new Error("offline");
		};
		for (let n = 0; n < 2; n++) await a.sync();
		const { records } = await openHeld(onlyRead(a.cache()));
		expect(records.get(id)).toMatchObject({
			...{ v: 0, s: 2, fix: "put_back", p: { deleted: true } },
			...{ theirs: { givenUp: true }, seal: { name: await nameNow() } },
			own: {
				name: deletion,
				seen: [...["2", "1"].map((n) => expect.stringMatching(`^${n}:`))],
			},
		});
	});

	it("a cache of a build that kept no seals counts as a cleared one, and nothing of it is left", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		ok(await a.do("categories.update", { id: w.id.red, name: "Rojo" }));
		const cache = a.cache();
		const all = await cache.entries("");
		const gone = "record:of a vault long ago";
		await cache.commit(
			[
				...all.flatMap(([key, text]): [string, string][] => {
					const { seal: _s, own: _o, form: _f, ...old } = JSON.parse(text);
					const isOurs = key.startsWith("record:") || key === "feed";
					return isOurs ? [[key, JSON.stringify(old)]] : [];
				}),
				[gone, JSON.stringify({ v: 1, s: 1, p: { table: "Expense" } })],
				["problem:x", JSON.stringify({ id: "x", kind: "altered" })],
			],
			1000,
		);
		await a.restart();
		const lunch = { id: w.id.lunch };
		await expect(a.read("expenses.get", lunch)).rejects.toThrow("not_ready");
		expect(await a.issues()).toEqual([]);
		expect((await a.sync()).status).toBe("ok");
		await b.sync();
		expect(await a.rows()).toEqual(await b.rows());
		const kept = (await cache.entries("")).map(([key]) => key);
		expect(kept).not.toContain(gone);
		expect(kept).not.toContain("problem:x");
		// And one of this form is read as it is.
		await a.restart();
		await a.read("expenses.get", lunch);
	});
}
