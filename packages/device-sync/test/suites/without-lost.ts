/** Turning off without the records that are lost: what a phone can still open, the receipt that says so, and who may go on with it. */
import { encodeSealed, sealRecord, VAULT_ENTITIES } from "@retrospend/crypto";
import { expect, it } from "vitest";
import { confirmedIn, digestOf, remainingIn } from "../../src";
import { newPeriod } from "../../src/period";
import { headId, recordId } from "../../src/records";
import type { Receipt } from "../../src/types";
import { spend, titles } from "../ledger";
import { type NewWorld, ok, type Phone, p, type World } from "../world";

const buy = async (w: World, phone: Phone, title: string) =>
	ok(await phone.do("expenses.create", spend(w, title, "1")));
const lunchIn = (w: World) => recordId(p, w.keys, "Expense", w.id.lunch);
const without = (phone: Phone) =>
	phone.store.period.receiptWithout() as Promise<Receipt>;
const remaining = (w: World, phone: Phone) =>
	remainingIn(w.baseHost, phone.cache());
const accepted = { without: true } as const;

export function withoutLostSuite(newWorld: NewWorld) {
	it("a receipt without the lost records ends no phone's period by itself, only with the person's word", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		await buy(w, b, "Taxi");
		const receipt = await without(a);
		await w.restore([]);
		await w.upload();
		await b.sync();
		for (const phone of [a, b]) {
			expect(await phone.store.period.read([receipt])).toBe("incomplete");
			expect(await phone.store.period.fits([receipt])).toBe(false);
			expect(await phone.store.period.fits([receipt], accepted)).toBe(true);
		}
		expect(await b.store.period.startOver([receipt])).toBe(false);
		expect((await b.store.period.known())?.head).toBe(1);
		// The word is no proof: with no receipt of this period nothing ends.
		const strange = { ...receipt, tag: newPeriod(p) };
		for (const none of [[], [strange]]) {
			expect(await b.store.period.fits(none, accepted)).toBe(false);
			expect(await b.store.period.startOver(none, accepted)).toBe(false);
		}
		expect(await b.sync()).toMatchObject({ otherPeriod: true, sent: 0 });
		expect(await b.store.period.startOver([receipt], accepted)).toBe(true);
		expect(await b.sync()).toMatchObject({ status: "ok", sent: 1 });
		expect(await titles(b)).toEqual(["Lunch", "Taxi"]);
	});

	it("is made where no whole one can be: with a record given up, a choice open or a damaged head", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		await w.backend.damage(lunchIn(w));
		const late = await w.fresh();
		await late.sync();
		await late.discard(lunchIn(w));
		await late.sync();
		expect(await late.store.period.owed()).toEqual([lunchIn(w)]);
		expect(await late.store.period.receiptFor()).toBeNull();
		const said = await without(late);
		expect(said.head).toBe(2);
		expect(await a.store.period.read([said])).toBe("incomplete");

		// The head as the server has it, which this phone can not open any more.
		await w.backend.damage(headId(p, w.keys), { raised: true });
		for (let n = 0; n < 2; n++) await late.sync();
		expect((await without(late)).head).toBe(3);
		expect((await remaining(w, late)).head.version).toBe(3);
	});

	it("on a phone that never read a head no other phone can read it, not even with the word", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		await w.backend.damage(headId(p, w.keys));
		const late = await w.fresh();
		await late.sync();
		expect(await late.store.period.known()).toBeNull();
		const [one, two] = [await without(late), await without(late)];
		expect(one.head).toBe(1);
		// A secret of its own each time, which nobody keeps.
		expect(one.tag).not.toBe(two.tag);
		expect(await a.store.period.read([one, two])).toBeNull();
		expect(await a.store.period.fits([one, two], accepted)).toBe(false);
	});

	it("there is none for a vault of another period, and none without a head", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const all = await w.pulled();
		await w.restore([]);
		await w.upload();
		expect(await a.sync()).toMatchObject({ otherPeriod: true });
		expect(await a.store.period.receiptWithout()).toBeNull();
		await w.restore(all.filter((r) => r.id !== headId(p, w.keys)));
		const late = await w.fresh();
		expect(await late.store.period.receiptWithout()).toBeNull();
	});

	it("each record is a row, a deletion or lost, and only the rows go back", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		await buy(w, a, "Taxi");
		await a.sync();
		ok(await a.do("expenses.delete", { params: { id: w.id.lunch } }));
		await a.sync();
		const whole = await remaining(w, a);
		const confirmed = await confirmedIn(w.baseHost, a.cache());
		expect(whole).toEqual({
			rows: confirmed.rows,
			head: confirmed.head,
			lost: 0,
			older: 0,
			isUnproven: false,
		});
		expect(digestOf(p, whole.rows)).toBe(confirmed.digest);

		// A has a copy of one, and nobody has the other.
		await w.backend.damage(recordId(p, w.keys, "Category", w.id.red));
		const late = await w.fresh();
		await late.sync();
		const now = await remaining(w, late);
		expect(now).toMatchObject({ lost: 1, older: 0 });
		expect(now.rows).toHaveLength(whole.rows.length - 1);
		// One deletion and the head are in the vault too.
		expect(now.rows.length + now.lost + 2).toBe((await w.pulled()).length);
		// Given up, it stays lost and is no deletion.
		await late.discard(recordId(p, w.keys, "Category", w.id.red));
		await late.sync();
		expect(await remaining(w, late)).toMatchObject({ lost: 1 });
	});

	it("says which rows are from an older copy", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const edit = { id: w.id.red, name: "Rojo" };
		ok(await b.do("categories.update", edit));
		await b.sync();
		// A never saw that name, and its own copy goes back.
		await w.backend.damage(recordId(p, w.keys, "Category", w.id.red));
		for (let n = 0; n < 3; n++) await a.sync();
		expect(await remaining(w, a)).toMatchObject({
			lost: 0,
			older: 1,
		});
	});

	it("a row whose newest version is a newer app's counts as an older copy", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const recordId = lunchIn(w);
		const place = { userId: w.userId, recordId, version: 2 };
		const record = { ...place, ...VAULT_ENTITIES.row };
		await w.put({
			[recordId]: {
				id: recordId,
				collectionId: record.collectionId,
				entity: record.entity,
				baseVersion: 1,
				ciphertext: encodeSealed(sealRecord(p, w.keys.sealWith, record, 3, {})),
			},
		});
		for (let n = 0; n < 2; n++) await a.sync();
		expect((await a.issues()).map((i) => i.kind)).toEqual(["unreadable"]);
		expect(await titles(a)).toEqual(["Lunch"]);
		expect(await remaining(w, a)).toMatchObject({ lost: 0, older: 1 });
	});

	// ── The head record is gone ─────────────────────────────────────────────

	/** Nothing of the head is left on the server; `more`: nor of these records. */
	async function loseHead(w: World, ...more: string[]) {
		const gone = [headId(p, w.keys), ...more];
		await w.restore((await w.pulled()).filter((r) => !gone.includes(r.id)));
	}
	const settled = async (...phones: Phone[]) => {
		for (let n = 0; n < 4; n++) for (const phone of phones) await phone.sync();
	};

	it("a phone with a copy makes it again in the same period: every phone goes on, and the ordinary receipt holds", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		await buy(w, a, "Taxi");
		await a.sync();
		await b.sync();
		const before = await a.store.period.known();
		const rows = await a.rows();
		await loseHead(w);
		await buy(w, b, "Tea");
		await settled(a, b);
		for (const phone of [a, b, await w.fresh()]) {
			expect(await phone.sync()).toMatchObject({ status: "ok", issues: 0 });
			expect(await titles(phone)).toEqual(["Lunch", "Taxi", "Tea"]);
			expect((await phone.store.period.known())?.secret).toBe(before?.secret);
			expect(await phone.store.period.owed()).toEqual([]);
			expect(await phone.store.period.receiptFor()).not.toBeNull();
		}
		expect(Object.keys(await a.rows())).toEqual(
			expect.arrayContaining(Object.keys(rows)),
		);
		const receipt = (await a.store.period.receiptFor()) as Receipt;
		expect(await b.store.period.read([receipt])).toBe("whole");
	});

	it("one whose copy went with its cache makes it too, and that head never says that nothing was lost", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		await buy(w, a, "Taxi");
		await a.sync();
		const { secret } = (await a.store.period.known()) ?? {};
		// A record went with the head, and nobody can tell.
		await loseHead(w, lunchIn(w));
		await a.wipeCache();
		await settled(a);
		// Once: there is no head, and what it remembers of one says nothing by then.
		expect(await a.discard(headId(p, w.keys))).toBe("done");
		await settled(a);
		expect(await a.sync()).toMatchObject({ status: "ok", issues: 0 });
		expect(await titles(a)).toEqual(["Taxi"]);
		const late = await w.fresh();
		expect(await late.sync()).toMatchObject({ status: "ok" });
		for (const phone of [a, late]) {
			expect((await phone.store.period.known())?.secret).toBe(secret);
			expect(await phone.store.period.owed()).toEqual([headId(p, w.keys)]);
			expect(await phone.store.period.receiptFor()).toBeNull();
			expect((await without(phone)).head).toBeGreaterThan(0);
		}
	});

	it("an old vault served without its head and then with it is still noticed, and gets no receipt", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		await buy(w, a, "Taxi");
		await a.sync();
		const old = await w.pulled();
		await buy(w, a, "Tea");
		await a.sync();
		await a.wipeCache();
		const head = headId(p, w.keys);
		await w.restore(old.filter((r) => r.id !== head));
		await settled(a);
		await w.restore(old);
		await settled(a);
		expect((await a.issues()).map((i) => i.kind)).toContain("older");
		expect(await a.store.period.receiptFor()).toBeNull();
	});

	it("nor does one made from a copy the vault does not add up to", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		await loseHead(w, lunchIn(w));
		await settled(a);
		// The person says so first.
		expect(await a.discard(headId(p, w.keys))).toBe("done");
		await settled(a);
		const late = await w.fresh();
		expect(await late.store.period.owed()).toContain(headId(p, w.keys));
		expect(await late.store.period.receiptFor()).toBeNull();
	});

	it("a phone that knows no period makes none, and nobody makes one in a vault that ended", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		let written = 0;
		const count = async (batch: Parameters<World["vault"]["writes"]>[0]) => {
			written++;
			return w.vault.writes(batch);
		};
		await loseHead(w);
		const late = w.phone();
		late.faults.writes = count;
		await late.restart();
		for (let n = 0; n < 3; n++)
			expect(await late.sync()).toMatchObject({ status: "syncing" });
		await w.restore([]);
		a.faults.writes = count;
		await settled(a);
		expect(written).toBe(0);
	});

	it("an old phone puts no head into the half-made vault of a second turn-on, and keeps its change", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		await buy(w, b, "Taxi");
		const receipt = (await a.store.period.receiptFor()) as Receipt;
		// Off, and on again elsewhere: the head goes with the last upload.
		await w.restore([]);
		await w.upload();
		const whole = await w.pulled();
		await loseHead(w);
		const half = await w.pulled();
		w.protection.state = "OFF";
		w.protection.receipts = [receipt];
		await settled(b);
		expect(await w.pulled()).toEqual(half);
		expect(await b.issues()).toEqual([]);
		// Nor for a server that says ON too early: the receipt tells.
		w.protection.state = "ON";
		await settled(b);
		expect(await w.pulled()).toEqual(half);
		expect(await b.issues()).toEqual([]);
		// Nor on the word OFF alone.
		Object.assign(w.protection, { state: "OFF", receipts: [] });
		await settled(b);
		expect(await w.pulled()).toEqual(half);
		expect(await b.issues()).toEqual([]);

		await w.restore(whole);
		Object.assign(w.protection, { state: "ON", receipts: [receipt] });
		expect(await b.sync()).toMatchObject({ otherPeriod: true, sent: 0 });
		expect(await b.store.period.startOver([receipt])).toBe(true);
		expect(await b.sync()).toMatchObject({ status: "ok", sent: 1 });
		expect(await titles(await w.fresh())).toEqual(["Lunch", "Taxi"]);
	});

	it("a head that is only on its way is never written over", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const head = headId(p, w.keys);
		b.faults.changes = async (q) => {
			const page = await w.vault.changes(q);
			return { ...page, records: page.records.filter((r) => r.id !== head) };
		};
		await b.wipeCache();
		await buy(w, a, "Taxi");
		await a.sync();
		const now = (await w.pulled()).find((r) => r.id === head);
		let tried = 0;
		b.faults.writes = async (batch) => {
			tried++;
			return w.vault.writes(batch);
		};
		for (let n = 1; n < 3; n++) {
			expect(await b.sync()).toMatchObject({ status: "syncing" });
			// Asked of the server once a sync, which refuses it.
			expect(tried).toBe(n);
		}
		b.faults.writes = undefined;
		expect((await w.pulled()).find((r) => r.id === head)).toEqual(now);
		b.faults.changes = undefined;
		await settled(b, a);
		for (const phone of [a, b])
			expect(await phone.sync()).toMatchObject({ status: "ok", issues: 0 });
		expect(await titles(b)).toEqual(["Lunch", "Taxi"]);
		expect(await b.store.period.owed()).toEqual([]);
	});
}
