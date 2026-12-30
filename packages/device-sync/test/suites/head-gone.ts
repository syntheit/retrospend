/**
 * A vault whose head is gone, or is an old one that nobody can open. Without a head
 * nothing says which records there are, so a server that takes it away could have a
 * phone vouch for whatever it gives. Nothing that opens leaves before the person
 * says so (mend.ts, `headAgain`). docs/roadmap/plan-content-binding.md, 6.1.
 */
import type { VaultWriteDto } from "@retrospend/api-contract/vault";
import { describe, expect, it } from "vitest";
import {
	headId,
	openWire,
	type Payload,
	recordId,
	type WireRecordDto,
} from "../../src/records";
import { spend } from "../ledger";
import { type NewWorld, ok, type Phone, p, type World } from "../world";

const headIn = (w: World) => headId(p, w.keys);
const lunchIn = (w: World) => recordId(p, w.keys, "Expense", w.id.lunch);
const edit = (w: World, title: string, amount = "12.5") => ({
	...{ id: w.id.lunch, title, amount },
	...{ currency: "ARS", date: "2026-12-23" },
});
const syncs = async (phone: Phone, times = 3) => {
	for (let n = 0; n < times; n++) await phone.sync();
};
const kinds = async (phone: Phone) =>
	(await phone.issues()).map(({ kind }) => kind);
const listed = async (w: World, phone: Phone) =>
	(await phone.issues()).find(({ id }) => id === headIn(w));
const WAITS = { kind: "withheld", isHead: true, discarding: "puts_back" };
const headNow = async (w: World): Promise<Payload | undefined> => {
	const wire = (await w.pulled()).find(({ id }) => id === headIn(w));
	const opened = wire && openWire(p, w.keys, wire);
	return opened && "payload" in opened ? opened.payload : undefined;
};
const titleOn = async (phone: Phone, w: World) =>
	(await phone.read<{ title: string }>("expenses.get", { id: w.id.lunch }))
		.title;
const without = async (w: World, id: string) =>
	(await w.pulled()).filter((r) => r.id !== id);
/** Everything the phone sends from here on. */
function watch(w: World, phone: Phone): VaultWriteDto[] {
	const sent: VaultWriteDto[] = [];
	phone.faults.writes = async (batch) => {
		sent.push(...batch.writes);
		return w.vault.writes(batch);
	};
	return sent;
}
/** A has Dinner, and the vault comes back with the row of before and no head. */
async function goneWithARow(w: World) {
	const [a, b] = await w.phones(2);
	const old = (await w.pulled()).find(({ id }) => id === lunchIn(w));
	ok(await a.do("expenses.update", edit(w, "Dinner")));
	await syncs(a);
	await syncs(b);
	const wires = await without(w, headIn(w));
	await w.restore(
		wires.map((r) => (r.id === lunchIn(w) ? (old as WireRecordDto) : r)),
	);
	return { a, b };
}

export function headGoneSuite(newWorld: NewWorld) {
	describe("a vault without a head", () => {
		it("that this phone's copy fits gets it again by itself, with no mark, and nobody is asked", async () => {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			await w.restore(await without(w, headIn(w)));
			await syncs(a);
			expect(await headNow(w)).toBeDefined();
			expect((await headNow(w))?.unproven).toBeUndefined();
			await syncs(b);
			expect([await a.issues(), await b.issues()]).toEqual([[], []]);
		});

		it("that it does not fit waits for the tap, and all that leaves before it opens under no key", async () => {
			const w = await newWorld();
			const { a, b } = await goneWithARow(w);
			const sent = watch(w, a);
			ok(await a.do("expenses.create", spend(w, "Taxi", "5")));
			for (let n = 0; n < 2; n++) {
				expect(await a.sync()).toMatchObject({ status: "syncing", sent: 0 });
				expect(await a.issues()).toMatchObject([WAITS]);
				// What it was given is not taken in.
				expect(await titleOn(a, w)).toBe("Dinner");
				expect(await a.store.period.receiptFor()).toBeNull();
			}
			await a.restart();
			expect(await a.issues()).toMatchObject([WAITS]);
			expect(await headNow(w)).toBeUndefined();
			// The question, once: the head's place and one that no record has.
			expect(sent).toHaveLength(2);
			expect(sent[0]).toMatchObject({ id: headIn(w), baseVersion: 0 });
			// In the shape of a record, or the server would refuse to look.
			for (const { ciphertext } of sent) {
				const bytes = Buffer.from(ciphertext ?? "", "base64url");
				expect([...bytes.subarray(0, 18)]).toEqual([
					...[1, 1],
					...w.keys.sealWith.keyId,
				]);
				expect(bytes).toHaveLength(42 + 64 + 16);
			}
			for (const write of sent)
				for (const version of [1, write.baseVersion + 1])
					expect(
						openWire(p, w.keys, {
							...{ ...write, version, deletedAt: null },
						} as WireRecordDto),
					).toMatchObject({ bad: "altered" });

			await a.discard(headIn(w));
			await syncs(a);
			expect((await headNow(w))?.unproven).toBe("");
			expect(await a.store.period.owed()).toContain(headIn(w));
			expect(await a.store.period.receiptFor()).toBeNull();
			// What the vault lacks is asked about, and the change is there.
			for (const phone of [a, b]) {
				await syncs(phone);
				expect(await kinds(phone)).toContain("set_aside");
				expect(await titleOn(phone, w)).toBe("Lunch");
			}
			const late = await w.fresh();
			expect(
				Object.values(await late.rows()).map(({ row }) => row.title),
			).toContain("Taxi");
		});

		it("is not said of one whose feed only lags, nor without a word of the server on the head", async () => {
			const answers: [string, (() => never) | undefined][] = [
				["it is there", undefined],
				[
					"no answer",
					() => {
						throw new TypeError("offline");
					},
				],
				[
					"a conflict that names nothing",
					() => {
						throw Object.assign(new Error("no"), {
							...{ status: 409, code: "conflict" },
							data: { conflictIds: [] },
						});
					},
				],
			];
			for (const [name, answer] of answers) {
				const w = await newWorld();
				const [a, b] = await w.phones(2);
				ok(await b.do("expenses.update", edit(w, "Dinner")));
				await syncs(b);
				const id = headIn(w);
				a.faults.changes = async (query) => {
					const page = await w.vault.changes(query);
					return { ...page, records: page.records.filter((r) => r.id !== id) };
				};
				if (answer) a.faults.writes = async () => answer();
				for (let n = 0; n < 2; n++) {
					expect(await a.sync(), name).toMatchObject({ status: "syncing" });
					expect(await a.issues(), name).toEqual([]);
				}
				a.faults.changes = a.faults.writes = undefined;
				await syncs(a);
				expect(await a.issues(), name).toEqual([]);
				expect(await titleOn(a, w), name).toBe("Dinner");
			}
		});

		it("stays listed when the server says from then on that nothing changed", async () => {
			const w = await newWorld();
			const { a } = await goneWithARow(w);
			let isTold = false;
			a.faults.changes = async ({ cursor }) => {
				const { records } = await w.vault.changes({});
				const all = isTold && cursor ? [] : records;
				return { records: all, cursor: cursor ?? "all", hasMore: false };
			};
			await a.sync();
			isTold = true;
			for (let n = 0; n < 2; n++) {
				expect(await a.issues()).toMatchObject([WAITS]);
				await a.sync();
			}
			expect(await a.issues()).toMatchObject([WAITS]);
		});

		it("that comes back whole takes the question away", async () => {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			ok(await b.do("expenses.update", edit(w, "Dinner")));
			await syncs(b);
			const whole = await w.pulled();
			await w.restore(await without(w, headIn(w)));
			await syncs(a);
			expect(await a.issues()).toMatchObject([WAITS]);
			await w.restore(whole);
			await syncs(a);
			expect(await a.issues()).toEqual([]);
			expect(await titleOn(a, w)).toBe("Dinner");
			expect(await a.store.period.receiptFor()).not.toBeNull();
		});

		it("is shown as possibly incomplete on a phone that lost its cache, which can make one at the tap too", async () => {
			const w = await newWorld();
			const { a } = await goneWithARow(w);
			await a.wipeCache();
			for (let n = 0; n < 2; n++) {
				await a.sync();
				expect(await a.store.isPartial()).toBe(true);
				expect(await titleOn(a, w)).toBe("Lunch");
				expect(await listed(w, a)).toMatchObject(WAITS);
			}
			await a.discard(headIn(w));
			await syncs(a);
			expect((await headNow(w))?.unproven).toBe("");
			ok(await a.do("expenses.create", spend(w, "Taxi", "5")));
			await syncs(a);
			const late = await w.fresh();
			expect(await late.store.period.receiptFor()).toBeNull();
			expect(await late.rows()).toEqual(await a.rows());
		});

		it("that comes back whole takes the question away on a phone without its cache too, which was shown an older one before", async () => {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const old = await w.pulled();
			ok(await b.do("expenses.update", edit(w, "Dinner")));
			await syncs(b);
			await syncs(a);
			const newest = await w.pulled();
			await a.wipeCache();
			await a.restart();
			await w.restore(old);
			await syncs(a);
			expect(await listed(w, a)).toMatchObject({ kind: "older" });
			await w.restore(newest.filter(({ id }) => id !== headIn(w)));
			await syncs(a);
			expect(await listed(w, a)).toMatchObject(WAITS);
			await w.restore(newest);
			await syncs(a);
			expect(await a.issues()).toEqual([]);
			expect(await titleOn(a, w)).toBe("Dinner");
			expect(await a.store.period.receiptFor()).not.toBeNull();
		});

		it("is told from a record: what is listed of the head says so, whatever is wrong with it, and nothing else does", async () => {
			const w = await newWorld();
			await w.phones(1);
			for (const id of [headIn(w), lunchIn(w)])
				await w.backend.damage(id, { nonce: true });
			const late = await w.fresh();
			await syncs(late);
			const all = await late.issues();
			expect(all.length).toBeGreaterThan(0);
			for (const issue of all)
				expect([issue.id === headIn(w), "isHead" in issue]).toEqual(
					issue.id === headIn(w) ? [true, true] : [false, false],
				);
			expect(all.map(({ id }) => id).sort()).toEqual(
				[headIn(w), lunchIn(w)].sort(),
			);
		});

		it("two phones that both tapped make one", async () => {
			const w = await newWorld();
			const { a, b } = await goneWithARow(w);
			for (const phone of [a, b]) {
				await syncs(phone);
				await phone.discard(headIn(w));
			}
			for (let n = 0; n < 3; n++)
				for (const phone of [a, b]) await phone.sync();
			for (const phone of [a, b]) {
				expect(await listed(w, phone)).toBeUndefined();
				expect(await titleOn(phone, w)).toBe("Lunch");
			}
			expect((await headNow(w))?.unproven).toBe("");
		});
	});

	it("a damaged head of an older vault goes back at the tap though its number is lower: changes arrive, and both phones list what is lost", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const old = await w.pulled();
		for (const title of ["Dinner", "Supper"]) {
			ok(await a.do("expenses.update", edit(w, title)));
			await syncs(a);
		}
		await syncs(b);
		await w.restore(old);
		await w.backend.damage(headIn(w));
		await syncs(a);
		expect(await listed(w, a)).toMatchObject({
			...{ kind: "altered", discarding: "puts_back" },
		});
		await a.discard(headIn(w));
		await syncs(a, 4);
		expect((await headNow(w))?.unproven).toBe("");
		ok(await a.do("expenses.create", spend(w, "Taxi", "5")));
		await syncs(a);
		for (const phone of [a, b]) {
			await syncs(phone);
			expect(await titleOn(phone, w)).toBe("Lunch");
			expect(await kinds(phone)).toContain("set_aside");
		}
		const late = await w.fresh();
		expect(
			Object.values(await late.rows()).map(({ row }) => row.title),
		).toContain("Taxi");
	});
}
