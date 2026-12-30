/**
 * Records the server has in a version nobody can use: what a phone with a good
 * copy does, what giving one up means, and when a receipt may say that
 * everything any phone had confirmed was handed back.
 */

import { encodeSealed, sealRecord, VAULT_ENTITIES } from "@retrospend/crypto";
import { expect, it } from "vitest";
import { LEASE_MS } from "../../src/lease";
import { DiscardRefused } from "../../src/mend";
import { pullPages } from "../../src/pull";
import { headId, openWire, recordId, withWords } from "../../src/records";
import type { Issue } from "../../src/types";
import { balanceOf, books, spend, titles } from "../ledger";
import { Crash, type NewWorld, ok, type Phone, p, type World } from "../world";

const kinds = async (phone: Phone) =>
	(await phone.issues()).map((i) => i.kind).sort();
const buy = async (w: World, phone: Phone, title: string, amount: string) =>
	ok<{ expense: { id: string } }>(
		await phone.do("expenses.create", spend(w, title, amount)),
	).expense.id;
const rename = async (w: World, phone: Phone, title: string, amount = "12.5") =>
	ok(
		await phone.do("expenses.update", {
			id: w.id.lunch,
			title,
			amount,
			currency: "ARS",
			date: "2026-12-23",
		}),
	);
const titleOf = async (phone: Phone, id: string) =>
	(await phone.read<{ title: string }>("expenses.get", { id })).title;
const receipt = (phone: Phone, head?: number) =>
	phone.store.period.receiptFor(head);
const lunchIn = (w: World) => recordId(p, w.keys, "Expense", w.id.lunch);
const versionOf = async (w: World, id: string) =>
	(await w.pulled()).find((r) => r.id === id)?.version;
/** A head as an app with a later schema seals it. */
const later = (w: World, version: number) => {
	const place = { userId: w.userId, recordId: headId(p, w.keys), version };
	return encodeSealed(
		sealRecord(p, w.keys.sealWith, { ...place, ...VAULT_ENTITIES.head }, 3, {}),
	);
};
/** The issue of a record. */
const about = async (phone: Phone, id: string) =>
	(await phone.issues()).find((i) => i.id === id) as Extract<
		Issue,
		{ discarding?: unknown }
	>;
/** Both phones and one that starts now have the same rows, may leave a receipt on them, and every balance is what its legs say. */
async function agree(w: World, ...phones: Phone[]) {
	const fresh = await settled(w, ...phones);
	for (const [stored, byLegs] of Object.values(await books(fresh)))
		expect(stored).toBe(byLegs);
}
/** The same, of a balance the person typed over legs that do not explain it. */
async function settled(w: World, ...phones: Phone[]) {
	return sameOn(w, phones, []);
}
/** Under a head that was mended from an older copy: the rows are the same, and nobody ever vouches for them again. */
async function agreeUnproven(w: World, ...phones: Phone[]) {
	return sameOn(w, phones, [headId(p, w.keys)]);
}
async function sameOn(w: World, phones: Phone[], owed: string[]) {
	for (const phone of [...phones, ...phones])
		expect(await phone.sync()).toMatchObject({ status: "ok", issues: 0 });
	const fresh = await w.fresh();
	expect(await fresh.issues()).toEqual([]);
	for (const phone of [fresh, ...phones]) {
		expect(await phone.rows()).toEqual(await fresh.rows());
		expect(await phone.store.period.owed()).toEqual(owed);
		expect((await receipt(phone)) !== null).toBe(owed.length === 0);
		expect(await phone.store.isPartial()).toBe(owed.length > 0);
	}
	return fresh;
}
/** The accounts whose balance a phone asks to check. */
const asked = async (phone: Phone) =>
	(await phone.issues()).flatMap((i) =>
		i.kind === "check_balance" ? [i.account.id] : [],
	);

export function givenUpSuite(newWorld: NewWorld) {
	// ── The receipt ─────────────────────────────────────────────────────────

	it("a receipt is only for the head this phone is in step with", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		await buy(w, a, "Taxi", "100");
		await a.sync();
		expect((await receipt(a))?.head).toBe(2);
		expect((await receipt(a, 2))?.head).toBe(2);
		for (const head of [1, 3]) expect(await receipt(a, head)).toBeNull();
		await a.wipeCache();
		expect(await receipt(a)).toBeNull();
	});

	it("no receipt while an action waits, also one another opener took", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const task = await a.second();
		expect(await receipt(a)).not.toBeNull();
		ok(await task.write(w.action("expenses.create", spend(w, "Taxi", "100"))));
		expect(await receipt(a)).toBeNull();
		await a.sync();
		expect(await receipt(a)).not.toBeNull();
	});

	it("no receipt while an upload is in doubt", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		a.faults.writes = async (batch) => {
			await w.vault.writes(batch);
			throw new Error("the connection dropped");
		};
		// A head alone, so no action waits.
		expect(await a.store.period.raiseHead()).toBe(false);
		expect(await receipt(a)).toBeNull();
		a.faults.writes = undefined;
		await a.sync();
		expect((await receipt(a))?.head).toBe(2);
	});

	it("no receipt while rows a restored server lost wait for a decision", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const backup = await w.pulled();
		await buy(w, a, "Taxi", "100");
		await a.sync();
		await w.restore(backup);
		await a.sync();
		expect(await kinds(a)).toEqual(["set_aside"]);
		expect(await receipt(a, 1)).toBeNull();
		await a.discard((await a.issues())[0]?.id as string);
		expect((await receipt(a, 1))?.head).toBe(1);
	});

	it("no receipt for a vault the server has replaced with another period's", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		await w.restore([]);
		await w.upload();
		expect(await a.sync()).toMatchObject({ otherPeriod: true });
		expect(await receipt(a)).toBeNull();
	});

	it("a withheld record cannot be discarded, gives no receipt, and is taken back when the checksum fits again", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const head = headId(p, w.keys);
		const id = recordId(p, w.keys, "Expense", await buy(w, a, "Taxi", "100"));
		await a.sync();
		b.faults.changes = async (q) => {
			const page = await w.vault.changes(q);
			return { ...page, records: page.records.filter((r) => r.id !== id) };
		};
		await b.sync();
		expect(await about(b, head)).toMatchObject({
			kind: "withheld",
			discarding: "refused",
		});
		await expect(b.discard(head)).rejects.toMatchObject({
			name: "DiscardRefused",
			kind: "withheld",
		});
		await b.sync();
		expect(await kinds(b)).toEqual(["withheld"]);
		expect(await receipt(b)).toBeNull();
		b.faults.changes = undefined;
		await b.retry(head);
		await agree(w, b, a);
	});

	it("the discard of a damaged record is refused while `withheld` is open", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const hidden = recordId(p, w.keys, "Expense", await buy(w, a, "Tea", "1"));
		await a.sync();
		await w.backend.damage(lunchIn(w));
		const fresh = w.phone();
		fresh.faults.changes = async (q) => {
			const page = await w.vault.changes(q);
			return { ...page, records: page.records.filter((r) => r.id !== hidden) };
		};
		await fresh.restart();
		await fresh.sync();
		await fresh.sync();
		expect(await kinds(fresh)).toEqual(["altered", "withheld"]);
		expect(await about(fresh, lunchIn(w))).toMatchObject({
			discarding: "refused",
		});
		await expect(fresh.discard(lunchIn(w))).rejects.toMatchObject({
			name: "DiscardRefused",
			kind: "altered",
		});
		await fresh.sync();
		expect(await versionOf(w, lunchIn(w))).toBe(1);
		// Given everything, it may be.
		fresh.faults.changes = undefined;
		await fresh.retry(headId(p, w.keys));
		await fresh.sync();
		expect(await kinds(fresh)).toEqual(["altered"]);
		await fresh.discard(lunchIn(w));
		expect(await fresh.sync()).toMatchObject({ status: "ok", issues: 0 });
	});

	// ── Why a record is unreadable ──────────────────────────────────────────

	it("a record says whether a newer app made it or its key is missing, and a newer app's is never given up", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const lunch = lunchIn(w);
		const row = w.rows.find((r) => r.table === "Expense")?.row as never;
		const place = { userId: w.userId, recordId: lunch, ...VAULT_ENTITIES.row };
		const later = (version: number) =>
			encodeSealed(
				sealRecord(p, w.keys.sealWith, { ...place, version }, 3, {
					table: "Expense",
					row,
				}),
			);
		const words = await w.words();
		const sealed = (payload: object) => (version: number) =>
			w.sealAny(lunch, version - 1, withWords(payload as never, words))
				.ciphertext as string;
		const newer = {
			"a later schema": later,
			"a table it does not know": sealed({ table: "Tomorrow", row: {} }),
			"a payload it does not know": sealed({ table: "Expense", tomorrow: 1 }),
		};
		let version = 1;
		for (const [name, make] of Object.entries(newer)) {
			version++;
			await w.put({
				[lunch]: {
					id: lunch,
					...VAULT_ENTITIES.row,
					baseVersion: version - 1,
					ciphertext: make(version),
				},
			});
			for (const phone of [a, await w.fresh()]) {
				await phone.sync();
				expect(await about(phone, lunch), name).toMatchObject({
					kind: "unreadable",
					why: "newer_app",
					discarding: "refused",
				});
				await expect(phone.discard(lunch), name).rejects.toMatchObject({
					name: "DiscardRefused",
				});
				await phone.sync();
				expect(await receipt(phone), name).toBeNull();
			}
			expect(await versionOf(w, lunch), name).toBe(version);
		}
		await w.backend.damage(recordId(p, w.keys, "Category", w.id.red), {
			key: true,
		});
		const fresh = await w.fresh();
		expect(
			await about(fresh, recordId(p, w.keys, "Category", w.id.red)),
		).toMatchObject({
			kind: "unreadable",
			why: "missing_key",
			discarding: "gives_up",
		});
	});

	/**
	 * From here on the phones it is shown to get this record with bytes changed. The
	 * store itself takes none with another header.
	 */
	const changedTo = async (
		w: World,
		id: string,
		change: (bytes: Buffer) => void,
	) => {
		const stored = async () =>
			(await w.pulled()).find((r) => r.id === id)?.ciphertext as string;
		const bytes = Buffer.from(await stored(), "base64url");
		change(bytes);
		// The feed gives it once more.
		await w.backend.damage(id);
		const was = await stored();
		const ciphertext = bytes.toString("base64url");
		return (phone: Phone) => {
			phone.faults.changes = async (query) => {
				const page = await w.vault.changes(query);
				const records = page.records.map((r) =>
					r.ciphertext === was ? { ...r, ciphertext } : r,
				);
				return { ...page, records };
			};
		};
	};
	const spoil = (bytes: Buffer) => {
		bytes[bytes.length - 1] = 255 - (bytes.at(-1) as number);
	};

	it("a header of a form this app does not know may be a newer app's as well as damage, and is never given up", async () => {
		for (const at of [0, 1]) {
			const w = await newWorld();
			await w.phones(1);
			const show = await changedTo(w, lunchIn(w), (bytes) => {
				bytes[at] = 9;
				spoil(bytes);
			});
			// No phone at hand has a copy, and it does not open as one of this form.
			const phone = await w.fresh();
			show(phone);
			await phone.wipeCache();
			await phone.sync();
			expect(await about(phone, lunchIn(w))).toMatchObject({
				why: "newer_app",
				discarding: "refused",
			});
		}
	});

	it("a record or a head of which only those two bytes are damaged is read as it is, and nobody is told", async () => {
		for (const at of [0, 1])
			for (const which of ["record", "head"]) {
				const w = await newWorld();
				const [a] = await w.phones(1);
				const id = which === "head" ? headId(p, w.keys) : lunchIn(w);
				const show = await changedTo(w, id, (bytes) => {
					bytes[at] = 9;
				});
				for (const phone of [a, await w.fresh()]) {
					const name = `${which} ${at}`;
					show(phone);
					if (phone !== a) await phone.wipeCache();
					for (let n = 0; n < 2; n++) await phone.sync();
					expect(await phone.issues(), name).toEqual([]);
					expect(await titleOf(phone, w.id.lunch), name).toBe("Lunch");
					expect(await receipt(phone), name).not.toBeNull();
				}
				// The next version is sealed anew, header and all.
				await rename(w, a, "Dinner");
				expect(await a.sync()).toMatchObject({ status: "ok", sent: 1 });
				await agree(w, a);
			}
	});

	it("with its content damaged too it is damage to a phone that has that very sealing, which puts it back", async () => {
		for (const which of ["record", "head"]) {
			const w = await newWorld();
			const [a] = await w.phones(1);
			const id = which === "head" ? headId(p, w.keys) : lunchIn(w);
			const show = await changedTo(w, id, (bytes) => {
				bytes[0] = 9;
				spoil(bytes);
			});
			show(a);
			for (let n = 0; n < 2; n++) await a.sync();
			if (which === "head") {
				expect(await about(a, id)).toMatchObject({
					...{ kind: "altered", discarding: "puts_back" },
				});
				await a.discard(id);
			}
			await a.sync();
			expect(await versionOf(w, id), which).toBe(2);
			await agree(w, a);
		}
	});

	// ── Putting back and giving up ──────────────────────────────────────────

	it("a phone with a good copy puts a damaged record back by itself, and lists nothing", async () => {
		for (const how of [{}, { raised: true }] as const) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			await rename(w, a, "Dinner");
			await a.sync();
			await w.backend.damage(lunchIn(w), how);
			const seen: string[] = [];
			for (let n = 0; n < 3; n++) {
				await a.sync();
				seen.push(...(await kinds(a)));
			}
			expect(seen.filter((kind) => kind !== "withheld")).toEqual([]);
			expect(await titleOf(a, w.id.lunch)).toBe("Dinner");
			await agree(w, a, b);
		}
	});

	it("what was damaged only on the way is asked for again, and nothing is written over it", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		await rename(w, b, "Dinner");
		await b.sync();
		let isBroken = true;
		a.faults.changes = async (q) => {
			const page = await w.vault.changes(q);
			const records = page.records.map((r) =>
				isBroken && r.id === lunchIn(w) ? { ...r, ciphertext: "AAAA" } : r,
			);
			if (records.some((r) => r.ciphertext === "AAAA")) isBroken = false;
			return { ...page, records };
		};
		a.faults.writes = async () => expect.unreachable();
		await a.sync();
		expect(isBroken).toBe(false);
		expect(await titleOf(a, w.id.lunch)).toBe("Dinner");
		expect(await versionOf(w, lunchIn(w))).toBe(2);
	});

	it("a damaged record given up on a phone without a copy leaves a vault that adds up and no receipt, until a phone that has it wakes", async () => {
		for (const how of [{}, { raised: true }, { key: true }] as const) {
			const w = await newWorld();
			const [a] = await w.phones(1);
			const rows = Object.keys(await a.rows()).length;
			await w.backend.damage(lunchIn(w), how);
			const fresh = await w.fresh();
			expect(await about(fresh, lunchIn(w))).toMatchObject({
				discarding: "gives_up",
			});
			expect(await receipt(fresh)).toBeNull();
			await fresh.discard(lunchIn(w));
			// Before it was sent, and after a restart.
			expect(await receipt(fresh)).toBeNull();
			await fresh.restart();
			expect(await fresh.sync()).toMatchObject({ status: "ok", issues: 0 });
			expect(Object.keys(await fresh.rows())).toHaveLength(rows - 1);
			const other = await w.fresh();
			expect(await other.issues()).toEqual([]);
			for (const phone of [fresh, other]) {
				expect(await phone.store.period.owed()).toEqual([lunchIn(w)]);
				expect(await receipt(phone)).toBeNull();
			}
			// Nor after more writes on top.
			await buy(w, fresh, "Taxi", "100");
			await fresh.sync();
			expect(await receipt(fresh)).toBeNull();

			await a.sync();
			expect(await titles(a)).toEqual(["Lunch", "Taxi"]);
			await agree(w, a, fresh, other);
		}
	});

	it("B sleeps with version 2, A puts version 1 back and gets no receipt; B wakes and puts version 2 back, and then a receipt is possible", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		await rename(w, b, "Dinner");
		await b.sync();
		await w.backend.damage(lunchIn(w));
		await a.sync();
		expect(await titleOf(a, w.id.lunch)).toBe("Lunch");
		expect(await a.sync()).toMatchObject({ status: "ok", issues: 0 });
		expect(await titleOf(await w.fresh(), w.id.lunch)).toBe("Lunch");
		expect(await a.store.period.owed()).toEqual([lunchIn(w)]);
		expect(await receipt(a)).toBeNull();

		await b.sync();
		expect(await titleOf(b, w.id.lunch)).toBe("Dinner");
		await agree(w, a, b);
		expect(await titleOf(a, w.id.lunch)).toBe("Dinner");
	});

	it("no receipt from a phone that stopped before it could put its newer copy back", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		await rename(w, b, "Dinner");
		await b.sync();
		await w.backend.damage(lunchIn(w));
		await a.sync();
		const { swap } = b.actions;
		b.actions.swap = async (key, from, to) => {
			if (key.startsWith("batch:")) throw new Crash("stopped");
			return swap(key, from, to);
		};
		await b.sync().catch(() => undefined);
		b.actions.swap = swap;
		await b.restart();
		expect(await b.actions.keys("batch:")).toEqual([]);
		expect(await titleOf(b, w.id.lunch)).toBe("Dinner");
		expect(await receipt(b)).toBeNull();
		await b.sync();
		await agree(w, a, b);
	});

	it("a person's own delete that came first wins over a copy that was put back", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		ok(await b.do("expenses.delete", { params: { id: w.id.lunch } }));
		await b.sync();
		await w.backend.damage(lunchIn(w));
		await a.sync();
		expect(await titles(a)).toEqual(["Lunch"]);
		expect(await receipt(a)).toBeNull();
		await b.sync();
		await agree(w, a, b);
		expect(await titles(a)).toEqual([]);
	});

	it("a change made on top of an older copy stays, and what the newer one had more is set aside", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		await rename(w, b, "Dinner");
		await b.sync();
		await w.backend.damage(lunchIn(w));
		await a.sync();
		await rename(w, a, "Lunch", "99");
		await a.sync();
		await b.sync();
		expect(await b.issues()).toMatchObject([
			{ kind: "set_aside", rows: [{ change: "edited", columns: ["title"] }] },
		]);
		expect(await receipt(b)).toBeNull();
		ok(await b.retry((await b.issues())[0]?.id as string));
		await agree(w, b, a);
		expect(await a.read("expenses.get", { id: w.id.lunch })).toMatchObject({
			title: "Dinner",
			amount: "99",
		});
	});

	it("a gap stays open for a newer copy than the one that woke", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		await rename(w, b, "Two");
		await b.sync();
		const c = await w.fresh();
		await rename(w, c, "Three");
		await c.sync();
		await w.backend.damage(lunchIn(w));
		await a.sync();
		await rename(w, a, "Lunch", "99");
		await a.sync();
		// B has version 2 of 3.
		for (let n = 0; n < 2; n++) {
			await b.sync();
			for (const { id } of await b.issues()) await b.discard(id);
		}
		expect(await b.store.period.owed()).toEqual([lunchIn(w)]);
		expect(await receipt(b)).toBeNull();
		await c.sync();
		expect(await kinds(c)).toEqual(["set_aside"]);
		for (const { id } of await c.issues()) ok(await c.retry(id));
		await agree(w, c, a, b);
		expect(await titleOf(b, w.id.lunch)).toBe("Three");
	});

	it("a copy from before a restore neither goes back by itself nor closes a gap, whatever its number", async () => {
		for (const isEdited of [false, true]) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const c = await w.fresh();
			const backup = await w.pulled();
			await rename(w, a, "Dinner");
			await a.sync();
			await w.restore(backup);
			// Version 2 again, of another history, and damaged.
			await b.sync();
			await rename(w, b, "Brunch");
			await b.sync();
			await w.backend.damage(lunchIn(w));
			await c.sync();
			if (isEdited) await rename(w, c, "Lunch", "99");
			await c.sync();
			const at = String(isEdited);
			for (let n = 0; n < 2; n++) await a.sync();
			expect(await titleOf(await w.fresh(), w.id.lunch), at).toBe("Lunch");
			expect(await a.issues(), at).toMatchObject([
				{ kind: "set_aside", rows: [{ change: "edited", columns: ["title"] }] },
			]);
			expect(await a.store.period.owed(), at).toEqual([lunchIn(w)]);
			// The one that has the lost version does what it should.
			await b.sync();
			expect(await kinds(b), at).toEqual(isEdited ? ["set_aside"] : []);
			for (const phone of [a, b])
				for (const { id } of await phone.issues()) await phone.discard(id);
			await agree(w, b, a, c);
			expect(await titleOf(a, w.id.lunch), at).toBe(
				isEdited ? "Lunch" : "Brunch",
			);
		}
	});

	it("a copy from before a restore over a damaged record gives way to one from after it, and is listed then", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		await rename(w, a, "Dinner");
		await a.sync();
		await w.restore(backup);
		await b.sync();
		await rename(w, b, "Lunch", "77");
		await b.sync();
		await w.backend.damage(lunchIn(w));
		for (let n = 0; n < 2; n++) await a.sync();
		// Better than nothing, and nobody vouches for it.
		expect(await titleOf(await w.fresh(), w.id.lunch)).toBe("Dinner");
		expect(await a.store.period.owed()).toEqual([lunchIn(w)]);
		await b.sync();
		const amount = async (phone: Phone) =>
			(await phone.read<{ amount: string }>("expenses.get", { id: w.id.lunch }))
				.amount;
		expect(await amount(b)).toBe("77");
		await a.sync();
		// Also by B, which wrote over it: A may never have opened again.
		for (const phone of [a, b]) {
			expect(await phone.issues()).toMatchObject([
				{ kind: "set_aside", rows: [{ mine: { title: "Dinner" } }] },
			]);
			await phone.discard((await phone.issues())[0]?.id as string);
		}
		await agree(w, a, b);
		expect(await amount(a)).toBe("77");
	});

	it("what a copy from before a restore says and the newer one does not is listed also by the phone that writes over it, and it leaves no receipt till then (seed 12601428)", async () => {
		for (const does of ["edits", "deletes"]) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const backup = await w.pulled();
			if (does === "edits") await rename(w, b, "Lunch", "10");
			else ok(await b.do("expenses.delete", { params: { id: w.id.lunch } }));
			await b.sync();
			await w.restore(backup);
			// A dealt with the restore and has the record of the restored server.
			await a.sync();
			await w.backend.damage(lunchIn(w), { silent: true });
			// B alone knows what was lost, and it goes back as a copy of no known age.
			await b.sync();
			await b.sync();
			const there = Object.values(await (await w.fresh()).rows());
			const lunch = there.find(({ row }) => row.id === w.id.lunch)?.row;
			expect(lunch?.amount, does).toBe(does === "edits" ? "10" : undefined);
			// A has a copy whose age is known, which goes on top.
			await a.sync();
			expect(await a.issues(), does).toMatchObject([
				{
					kind: "set_aside",
					rows: [
						does === "edits"
							? {
									change: "edited",
									columns: ["amount"],
									mine: { amount: "10" },
								}
							: { change: "removed", rowId: w.id.lunch },
					],
				},
			]);
			expect(await receipt(a), does).toBeNull();
			const [lost] = await a.issues();
			ok(await a.retry(lost?.id as string));
			await agree(w, a, b);
			const now = (await a.rows())[lunchIn(w)]?.row;
			expect(now?.amount, does).toBe(does === "edits" ? "10" : undefined);
		}
	});

	it("what a phone writes over is listed once, though it meets it again before its own copy got there", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		await rename(w, b, "Dinner");
		await b.sync();
		await w.restore(backup);
		await a.sync();
		await w.backend.damage(lunchIn(w), { silent: true });
		await b.sync();
		await b.sync();
		// A conflict nothing explains makes the next pull go over everything.
		a.faults.writes = async () => {
			throw Object.assign(new Error(), { status: 409, code: "conflict" });
		};
		await a.sync();
		expect(await kinds(a)).toEqual(["set_aside"]);
		await a.discard((await a.issues())[0]?.id as string);
		a.faults.writes = undefined;
		await a.sync();
		expect(await a.issues()).toEqual([]);
		await b.sync();
		for (const { id } of await b.issues()) await b.discard(id);
		await agree(w, a, b);
		expect(await titleOf(b, w.id.lunch)).toBe("Lunch");
	});

	it("an older copy that a phone writes over is not listed, whatever the clocks said: that phone knew of it", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		await rename(w, b, "Dinner");
		await b.sync();
		await a.sync();
		// The clock of A goes back, so its later edit has the earlier time.
		w.wait(-3 * 3_600_000);
		await rename(w, a, "Brunch");
		await a.sync();
		await w.backend.damage(lunchIn(w));
		await b.sync();
		expect(await titleOf(await w.fresh(), w.id.lunch)).toBe("Dinner");
		await a.sync();
		expect(await a.issues()).toEqual([]);
		await agree(w, a, b);
		expect(await titleOf(b, w.id.lunch)).toBe("Brunch");
	});

	it("a phone that could not close a gap at once still does, whatever comes in between", async () => {
		for (const between of ["nothing", "another change", "a whole pull"]) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			await rename(w, b, "Dinner");
			await b.sync();
			await w.backend.damage(lunchIn(w));
			await a.sync();
			await rename(w, a, "Lunch", "99");
			await a.sync();
			b.faults.writes = async () => {
				// A conflict nothing explains makes the next pull go over everything.
				const isConflict = between === "a whole pull";
				throw Object.assign(
					new Error(),
					isConflict ? { status: 409, code: "conflict" } : {},
				);
			};
			await b.sync();
			expect(await receipt(b), between).toBeNull();
			await b.discard((await b.issues())[0]?.id as string);
			if (between === "another change") {
				await rename(w, a, "Lunch", "98");
				await a.sync();
				await b.sync();
			}
			await a.sync();
			expect(await a.store.period.owed(), between).toEqual([lunchIn(w)]);
			b.faults.writes = undefined;
			await agree(w, b, a);
		}
	});

	it("a record given up while another one is withheld is written over only once the vault adds up", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		await w.backend.damage(lunchIn(w), { raised: true });
		const fresh = await w.fresh();
		await fresh.discard(lunchIn(w));
		const taxi = recordId(p, w.keys, "Expense", await buy(w, a, "Taxi", "1"));
		// A knows nothing of the damage: the feed did not get that far.
		const { changes } = w.vault;
		a.faults.changes = async (q) => {
			const page = await changes(q);
			const records = page.records.filter((r) => r.id !== lunchIn(w));
			return { ...page, records };
		};
		await a.sync();
		fresh.faults.changes = async (q) => {
			const page = await changes(q);
			return { ...page, records: page.records.filter((r) => r.id !== taxi) };
		};
		for (let n = 0; n < 3; n++) await fresh.sync();
		expect(await kinds(fresh)).toEqual(["withheld"]);
		expect(await versionOf(w, lunchIn(w))).toBe(2);
		a.faults.changes = fresh.faults.changes = undefined;
		await fresh.retry(headId(p, w.keys));
		await fresh.sync();
		await agree(w, fresh, a);
		expect(await titles(fresh)).toEqual(["Lunch", "Taxi"]);
	});

	it("two phones with the same copy put it back once", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const taxi = await buy(w, a, "Taxi", "100");
		await a.sync();
		await b.sync();
		const id = recordId(p, w.keys, "Expense", taxi);
		await w.backend.damage(id);
		await Promise.all([a.sync(), b.sync()]);
		await agree(w, a, b);
		expect(await versionOf(w, id)).toBe(2);
		expect(await balanceOf(b, w.id.cash)).toBe("900");
	});

	it("under a key this phone lacks its own copy goes back only when the person says so", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		await w.backend.damage(lunchIn(w), { key: true });
		for (let n = 0; n < 2; n++) await a.sync();
		expect(await about(a, lunchIn(w))).toMatchObject({
			why: "missing_key",
			discarding: "puts_back",
			table: "Expense",
			rowId: w.id.lunch,
		});
		expect(await versionOf(w, lunchIn(w))).toBe(1);
		expect(await receipt(a)).toBeNull();
		await a.discard(lunchIn(w));
		await agree(w, a);
		expect(await titles(a)).toEqual(["Lunch"]);
	});

	it("nothing is written over a damaged record whose version is below the one this phone has", async () => {
		for (const key of [false, true]) {
			const w = await newWorld();
			const [a] = await w.phones(1);
			await rename(w, a, "Dinner");
			await a.sync();
			const red = recordId(p, w.keys, "Category", w.id.red);
			const hurt = (text: string) => {
				const bytes = Buffer.from(text, "base64url");
				const at = key ? 2 : bytes.length - 1;
				bytes[at] = 255 - (bytes[at] as number);
				return bytes.toString("base64url");
			};
			const { changes } = w.vault;
			a.faults.changes = async () => {
				const page = await pullPages(
					{ vault: { ...w.vault, changes } },
					undefined,
				);
				return {
					records: page.wires.map((r) =>
						r.id === lunchIn(w) || r.id === red
							? {
									...r,
									version: 1,
									ciphertext: hurt(r.ciphertext as string),
								}
							: r,
					),
					cursor: page.cursor,
					hasMore: false,
				};
			};
			const written: string[] = [];
			a.faults.writes = async (batch) => {
				written.push(...batch.writes.map((x) => x.id));
				return w.vault.writes(batch);
			};
			for (let n = 0; n < 3; n++) await a.sync();
			expect(await about(a, lunchIn(w)), String(key)).toMatchObject({
				discarding: "refused",
			});
			await expect(a.discard(lunchIn(w))).rejects.toMatchObject({
				name: "DiscardRefused",
			});
			await a.sync();
			expect(written).not.toContain(lunchIn(w));
			expect(await titleOf(a, w.id.lunch)).toBe("Dinner");
		}
	});

	it("damage that changed several versions in several ways withholds nothing, and each record can be settled", async () => {
		const w = await newWorld();
		await w.phones(1);
		const red = recordId(p, w.keys, "Category", w.id.red);
		const rent = recordId(p, w.keys, "RecurringTemplate", w.id.rent);
		await w.backend.damage(red);
		for (let n = 0; n < 3; n++)
			await w.backend.damage(lunchIn(w), { raised: true });
		await w.backend.damage(rent, { raised: true });
		const fresh = await w.fresh();
		expect(await kinds(fresh)).toEqual(["altered", "altered", "altered"]);
		for (const id of [red, rent, lunchIn(w)]) await fresh.discard(id);
		expect(await fresh.sync()).toMatchObject({ status: "ok", issues: 0 });
	});

	// ── Money ───────────────────────────────────────────────────────────────

	const legOf = async (phone: Phone, expenseId: string) =>
		Object.entries(await phone.rows()).find(
			([, r]) => r.row.expenseId === expenseId,
		) ?? ["", null];
	const cashIn = (w: World) => recordId(p, w.keys, "AssetAccount", w.id.cash);
	const type = async (w: World, phone: Phone, balance: string) =>
		ok(await phone.do("accounts.updateBalance", { id: w.id.cash, balance }));
	const offline = async () => {
		throw new Error("offline");
	};

	it("an exact copy of an account, a leg or a recorded balance goes back without a question", async () => {
		for (const how of [{}, { raised: true }] as const) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const taxi = await buy(w, a, "Taxi", "100");
			await type(w, a, "1500");
			await a.sync();
			await b.sync();
			const rows = Object.entries(await a.rows());
			const day = rows.find(([, r]) => r.table === "AssetSnapshot")?.[0];
			for (const id of [cashIn(w), (await legOf(a, taxi))[0], day as string])
				await w.backend.damage(id, how);
			for (const phone of [a, b, a, b, await w.fresh()]) {
				await phone.sync();
				expect(await asked(phone)).toEqual([]);
			}
			await agree(w, a, b);
			expect(await balanceOf(b, w.id.cash)).toBe("1500");
		}
	});

	it("an account that goes back from an older copy asks for its balance on every phone, until the person types it, says that it is right, or the newest copy is back", async () => {
		for (const end of ["typed", "typed as it is", "right", "newest copy"]) {
			const w = await newWorld();
			if (end === "typed")
				Object.assign(w.shared[0]?.row ?? {}, { homeCurrency: "ARS" });
			const [a, b] = await w.phones(2);
			await buy(w, a, "Taxi", "100");
			await a.sync();
			await w.backend.damage(cashIn(w));
			for (let n = 0; n < 2; n++) await b.sync();
			const fresh = await w.fresh();
			for (const phone of [b, fresh]) {
				expect(await phone.issues(), end).toEqual([
					{
						id: cashIn(w),
						kind: "check_balance",
						account: { id: w.id.cash, name: "cash" },
						budget:
							end === "typed" ? { id: w.id.book, name: "Personal" } : null,
						discarding: "confirms",
						seen: expect.any(String),
					},
				]);
				expect(await balanceOf(phone, w.id.cash), end).toBe("1000");
				expect(await receipt(phone), end).toBeNull();
			}
			if (end !== "newest copy") {
				// Nothing else ends it: no sync, no restart, no other write.
				await buy(w, b, "Tea", "5");
				await b.sync();
				ok(await b.do("categories.update", { id: w.id.red, name: "Rojo" }));
				await b.sync();
				await b.restart();
				await b.retry(cashIn(w));
				for (const phone of [b, fresh, a, b]) {
					await phone.sync();
					expect(await asked(phone), end).toEqual([w.id.cash]);
					expect(await receipt(phone), end).toBeNull();
				}
			}
			if (end === "typed") await type(w, b, "895");
			if (end === "typed as it is") await type(w, b, "995");
			if (end === "right") await b.discard(cashIn(w));
			if (end === "newest copy") await a.sync();
			await settled(w, b, a);
			expect(await balanceOf(a, w.id.cash), end).toBe(
				{ typed: "895", "newest copy": "900" }[end] ?? "995",
			);
		}
	});

	it("a typed balance settles it also when more is written before it is sent", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		await buy(w, a, "Taxi", "100");
		await a.sync();
		await w.backend.damage(cashIn(w));
		await b.sync();
		await type(w, b, "900");
		await buy(w, b, "Tea", "5");
		await b.sync();
		for (const phone of [b, await w.fresh()]) {
			expect(await phone.issues()).toEqual([]);
			expect(await balanceOf(phone, w.id.cash)).toBe("895");
		}
	});

	it("a leg or a recorded balance that goes back from an older copy leaves the balance alone and asks for it", async () => {
		for (const table of ["AccountLeg", "AssetSnapshot"]) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			await type(w, a, "1500");
			await a.sync();
			await b.sync();
			const rows = await b.rows();
			const [id, old] = Object.entries(rows).find(
				([, r]) => r.table === table,
			) as [string, (typeof rows)[string]];
			const cash = rows[cashIn(w)] as (typeof rows)[string];
			// Another phone makes both something else, and the disk loses one.
			const next =
				table === "AccountLeg" ? { amount: "530" } : { balance: "1530" };
			await w.put({
				[id]: { ...old, row: { ...old.row, ...next } } as never,
				[cashIn(w)]: {
					...cash,
					row: { ...cash.row, balance: "1530" },
				} as never,
			});
			await w.backend.damage(id);
			for (let n = 0; n < 2; n++) await a.sync();
			for (const phone of [a, await w.fresh()]) {
				expect(await asked(phone), table).toEqual([w.id.cash]);
				expect(await balanceOf(phone, w.id.cash), table).toBe("1530");
				expect((await phone.rows())[id]?.row, table).toEqual(old.row);
			}
		}
	});

	it("an account that comes back after it was given up asks for its balance: its legs may have gone on without it", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const taxi = await buy(w, a, "Taxi", "100");
		await a.sync();
		await w.backend.damage(cashIn(w));
		const fresh = await w.fresh();
		await fresh.discard(cashIn(w));
		await fresh.sync();
		ok(await fresh.do("expenses.delete", { params: { id: taxi } }));
		await fresh.sync();
		await a.sync();
		await fresh.sync();
		for (const phone of [a, fresh])
			expect(await asked(phone)).toEqual([w.id.cash]);
		await type(w, fresh, "1000");
		await settled(w, fresh, a);
	});

	it("a balance is not told right under a head nobody can read: a restore may still take legs that are in it", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const backup = await w.pulled();
		await buy(w, a, "Taxi", "70");
		await a.sync();
		await w.backend.damage(cashIn(w));
		const other = await w.fresh();
		await other.discard(cashIn(w));
		await other.sync();
		for (let n = 0; n < 2; n++) await a.sync();
		expect(await asked(a)).toEqual([w.id.cash]);
		await w.restore(backup);
		// Past the version this phone knows, or it could not write over it.
		for (let n = 0; n < 4; n++)
			await w.backend.damage(headId(p, w.keys), { raised: true });
		for (let n = 0; n < 2; n++) await a.sync();
		expect(await a.issues()).toContainEqual(
			expect.objectContaining({ kind: "check_balance", discarding: "refused" }),
		);
		await expect(
			a.store.discard(cashIn(w), "check_balance"),
		).rejects.toBeInstanceOf(DiscardRefused);
		await a.discard(headId(p, w.keys));
		for (let n = 0; n < 2; n++) await a.sync();
		// The server's rows are the ones by now, and the expense is a choice.
		expect(await books(a)).toMatchObject({ [w.id.cash]: [1000, 1000] });
		expect(await kinds(a)).toEqual(["set_aside"]);
	});

	it("nor while the keys are gone, and a sync answers that it is locked", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		await buy(w, a, "Taxi", "70");
		await a.sync();
		await w.backend.damage(cashIn(w));
		for (let n = 0; n < 2; n++) await b.sync();
		expect(await asked(b)).toEqual([w.id.cash]);
		b.lock();
		expect(await b.sync()).toMatchObject({ status: "locked", issues: 1 });
		expect(await b.issues()).toMatchObject([
			{ kind: "check_balance", discarding: "refused" },
		]);
	});

	it("nor while its own record alone cannot be read, in a vault that adds up", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		await buy(w, a, "Taxi", "70");
		await a.sync();
		await w.backend.damage(cashIn(w));
		for (let n = 0; n < 2; n++) await b.sync();
		expect(await asked(b)).toEqual([w.id.cash]);
		await w.backend.damage(cashIn(w), { key: true });
		for (let n = 0; n < 2; n++) await b.sync();
		expect(await kinds(b)).toEqual(["check_balance", "unreadable"]);
		await expect(
			b.store.discard(cashIn(w), "check_balance"),
		).rejects.toBeInstanceOf(DiscardRefused);
	});

	it("a deleted leg whose damaged record is written again exactly asks nothing", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const id = await buy(w, a, "Taxi", "100");
		await a.sync();
		const [leg] = await legOf(a, id);
		ok(await a.do("expenses.delete", { params: { id } }));
		await a.sync();
		await w.backend.damage(leg);
		for (let n = 0; n < 2; n++) await a.sync();
		expect(await versionOf(w, leg)).toBe(3);
		const fresh = await settled(w, a);
		expect(await balanceOf(fresh, w.id.cash)).toBe("1000");
	});

	it("a balance is asked for only once the copy of its account has gone back: a word on it before that would hide that the copy is old", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		ok(await b.do("accounts.update", { id: w.id.cash, name: "Wallet" }));
		await b.sync();
		await w.backend.damage(cashIn(w));
		a.faults.writes = offline;
		await a.sync();
		expect(await a.issues()).toEqual([]);
		expect(await a.store.discard(cashIn(w), "check_balance")).toBe(
			"not_listed",
		);
		expect(await receipt(a)).toBeNull();
		a.faults.writes = undefined;
		await a.sync();
		expect(await asked(a)).toEqual([w.id.cash]);
		// The other phone still learns that its newer copy is the one that counts.
		const fresh = await settled(w, b, a);
		for (const phone of [a, b, fresh])
			expect((await phone.rows())[cashIn(w)]?.row.name).toBe("Wallet");
	});

	it("an account that was given up and is on its way back is not lost by a word on its balance", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		await buy(w, a, "Taxi", "100");
		await a.sync();
		await w.backend.damage(cashIn(w));
		const other = await w.fresh();
		await other.discard(cashIn(w));
		await other.sync();
		a.faults.writes = offline;
		await a.sync();
		await a.discard(cashIn(w));
		// The vault is looked over again before the copy has left.
		await w.backend.damage(cashIn(w));
		a.faults.writes = undefined;
		for (let n = 0; n < 3; n++) await a.sync();
		for (const phone of [a, await w.fresh()]) {
			expect(await balanceOf(phone, w.id.cash)).toBe("900");
			expect(await asked(phone)).toEqual([w.id.cash]);
		}
	});

	it("a leg whose expense was deleted while nobody could read it goes too, and its account asks for the balance", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const taxi = await buy(w, a, "Taxi", "100");
		await a.sync();
		const [leg] = await legOf(a, taxi);
		await w.backend.damage(leg);
		const fresh = await w.fresh();
		await fresh.discard(leg);
		await fresh.sync();
		ok(await fresh.do("expenses.delete", { params: { id: taxi } }));
		await fresh.sync();
		expect(await balanceOf(fresh, w.id.cash)).toBe("900");
		// Offline at first: the question is asked again over newer rows.
		a.faults.writes = offline;
		await a.sync();
		a.faults.writes = undefined;
		await buy(w, fresh, "Tea", "5");
		await fresh.sync();
		await a.sync();
		await fresh.sync();
		expect((await fresh.rows())[leg]).toBeUndefined();
		for (const phone of [a, fresh])
			expect(await asked(phone)).toEqual([w.id.cash]);
		await type(w, a, "995");
		await settled(w, a, fresh);
		expect(await titles(fresh)).toEqual(["Lunch", "Tea"]);
	});

	it("an opener that sleeps in a cache write and is overtaken puts no old rows over the newer ones", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		await buy(w, b, "Tea", "5");
		await b.sync();
		// The app falls asleep while it stores the tea; the task books a taxi.
		const cache = a.cache();
		const { commit } = cache;
		let taxi = "";
		cache.commit = async (entries, turn) => {
			const all = [...entries];
			if (!taxi && all.some(([key]) => key.startsWith("record:"))) {
				taxi = "asleep";
				w.wait(LEASE_MS * 2);
				const task = await a.second();
				const action = w.action("expenses.create", spend(w, "Taxi", "100"));
				const made = ok<{ expense: { id: string } }>(await task.write(action));
				taxi = made.expense.id;
				expect((await task.sync()).sent).toBe(1);
			}
			return commit(all, turn);
		};
		expect(await a.sync()).toMatchObject({ status: "syncing" });
		cache.commit = commit;
		// Before anything is pulled again.
		expect(await a.rows()).toEqual(await (await w.fresh()).rows());
		for (const [stored, byLegs] of Object.values(await books(a)))
			expect(stored).toBe(byLegs);
		// So what it puts back is exact.
		await w.backend.damage((await legOf(a, taxi))[0]);
		await w.backend.damage(cashIn(w));
		for (let n = 0; n < 2; n++) await a.sync();
		await agree(w, a, b);
		expect(await balanceOf(b, w.id.cash)).toBe("895");
		expect((await legOf(b, taxi))[1]?.row.amount).toBe("-100");
	});

	it("an account put back while one of its legs could not be read asks for its balance, also after the leg is back", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const taxi = await buy(w, b, "Taxi", "100");
		await b.sync();
		await w.backend.damage((await legOf(b, taxi))[0]);
		await w.backend.damage(cashIn(w));
		// A has the account of before the taxi, and never saw the leg.
		await a.sync();
		await buy(w, a, "Tea", "5");
		await a.sync();
		await b.sync();
		await a.sync();
		expect((await legOf(a, taxi))[1]?.row.amount).toBe("-100");
		for (const phone of [a, b]) expect(await asked(phone)).toEqual([w.id.cash]);
		await type(w, a, "895");
		await settled(w, a, b);
	});

	// ── The head ────────────────────────────────────────────────────────────

	it("a damaged head is written again only by a phone that has one, at the person's word", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const head = headId(p, w.keys);
		await buy(w, b, "Tea", "50");
		await b.sync();
		await w.backend.damage(head);
		const fresh = await w.fresh();
		expect(await about(fresh, head)).toMatchObject({ discarding: "refused" });
		await expect(fresh.discard(head)).rejects.toMatchObject({
			name: "DiscardRefused",
		});
		await buy(w, a, "Taxi", "100");
		for (let n = 0; n < 2; n++)
			expect(await a.sync()).toMatchObject({ sent: 0 });
		expect(await about(a, head)).toMatchObject({ discarding: "puts_back" });
		expect(await receipt(a)).toBeNull();
		await a.discard(head);
		expect(await a.sync()).toMatchObject({ status: "ok", sent: 1, issues: 0 });
		// Its copy was of the head before, so it cannot say what the lost one did.
		expect(await receipt(a)).toBeNull();
		expect(await a.store.period.owed()).toEqual([head]);
		// The phone that was in step with the lost one closes the gap, and the mark
		// that the contents were taken as they were stays all the same.
		await b.sync();
		await agreeUnproven(w, b, a);
		expect(await titles(a)).toEqual(["Lunch", "Taxi", "Tea"]);
	});

	it("the phone that was in step with a lost head closes it also when nothing was written on it since", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const head = headId(p, w.keys);
		await buy(w, b, "Tea", "50");
		await b.sync();
		await w.backend.damage(head);
		for (let n = 0; n < 2; n++) await a.sync();
		await a.discard(head);
		await a.sync();
		expect(await a.store.period.owed()).toEqual([head]);
		await b.sync();
		await agreeUnproven(w, b, a);
	});

	it("a phone that was not in step with a lost head does not say what it counted", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const head = headId(p, w.keys);
		const c = await w.fresh();
		const taxi = recordId(p, w.keys, "Expense", await buy(w, c, "Taxi", "1"));
		await c.sync();
		b.faults.changes = async (q) => {
			const page = await w.vault.changes(q);
			return { ...page, records: page.records.filter((r) => r.id !== taxi) };
		};
		for (let n = 0; n < 2; n++) await b.sync();
		expect(await kinds(b)).toEqual(["withheld"]);
		await w.backend.damage(head);
		for (let n = 0; n < 2; n++) await a.sync();
		await a.discard(head);
		await a.sync();
		b.faults.changes = undefined;
		for (let n = 0; n < 3; n++) await b.sync();
		if ((await kinds(b)).length > 0) await b.retry(head);
		for (const phone of [b, a, b]) await phone.sync();
		expect(await b.issues()).toEqual([]);
		for (const phone of [a, b]) {
			expect(await phone.store.period.owed()).toEqual([head]);
			expect(await receipt(phone)).toBeNull();
		}
	});

	it("a head of the same number from before a restore is not taken for the damaged one", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const head = headId(p, w.keys);
		const backup = await w.pulled();
		await buy(w, a, "Taxi", "100");
		await a.sync();
		await w.restore(backup);
		await buy(w, b, "Tea", "50");
		await b.sync();
		expect(await versionOf(w, head)).toBe(2);
		await w.backend.damage(head);
		for (let n = 0; n < 2; n++) await a.sync();
		await a.discard(head);
		await a.sync();
		// Its number says nothing, so whoever comes later may know of something more.
		const wire = (await w.pulled()).find(({ id }) => id === head);
		const now = wire && openWire(p, w.keys, wire);
		expect(now).toMatchObject({
			payload: { mended: { from: 0, at: 3, gap: [0, 2] } },
		});
		for (const phone of [b, a, b])
			expect(await phone.sync()).toMatchObject({ status: "ok" });
		for (const phone of [a, b, await w.fresh()])
			expect(await kinds(phone)).not.toContain("withheld");
		// What A had alone is listed. B was in step with the lost head, but the one
		// there is now was made anew over what A held: nobody vouches for that.
		expect(await kinds(a)).toEqual(["set_aside"]);
		expect(await titles(b)).toEqual(["Lunch", "Tea"]);
		expect(await receipt(b)).toBeNull();
	});

	it("an old try whose writes got there by a later upload says nothing of a damaged record: what this phone did since stays (seed 12801601)", async () => {
		for (const does of ["deletes", "edits"]) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const backup = await w.pulled();
			await rename(w, b, "Two");
			await b.sync();
			// A try that never gets there: version 3 of the row, and a new category.
			await rename(w, b, "Three");
			ok(await b.do("categories.create", { name: "Trips" }));
			b.faults.writes = async () => {
				throw new Error("offline");
			};
			await b.sync();
			await w.restore(backup);
			b.faults.writes = undefined;
			// Both go in after the restore, with something newer on the row.
			if (does === "edits") await rename(w, b, "Four");
			else ok(await b.do("expenses.delete", { params: { id: w.id.lunch } }));
			await b.sync();
			expect(await versionOf(w, lunchIn(w))).toBe(2);
			// The head is written again by a phone that knows of no upload of B.
			await w.backend.damage(lunchIn(w), { raised: true });
			await w.backend.damage(headId(p, w.keys));
			await a.sync();
			await a.discard(headId(p, w.keys));
			await a.sync();
			await b.sync();
			await b.sync();
			const now = (await b.rows())[lunchIn(w)]?.row;
			expect(now?.title, does).toBe(does === "edits" ? "Four" : undefined);
		}
	});

	it("an expense somebody deleted after a restore is listed with its leg by a phone that heard of that under a lost head (seed 13002710)", async () => {
		// By hand: cash 1000 less 100 for the taxi is 900, also once that is kept.
		for (const edits of [1, 2]) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const id = await buy(w, a, "Taxi", "100");
			await a.sync();
			await b.sync();
			const backup = await w.pulled();
			const taxi = { id, amount: "100", currency: "ARS", date: "2026-12-24" };
			for (const title of ["Cab", "Ride"].slice(0, edits)) {
				ok(await b.do("expenses.update", { ...taxi, title }));
				await b.sync();
			}
			await w.restore(backup);
			await a.sync();
			ok(await a.do("expenses.delete", { params: { id } }));
			await a.sync();
			const head = headId(p, w.keys);
			await w.backend.damage(head);
			// B has an edit A never knew of, and nobody can say what the vault is.
			await b.sync();
			await a.sync();
			await a.discard(head);
			await a.sync();
			await b.sync();
			const at = String(edits);
			const listed = (await b.issues()).flatMap((i) =>
				i.kind === "set_aside" ? [i.rows.map((r) => r.table).sort()] : [],
			);
			expect(listed, at).toEqual([["AccountLeg", "Expense"]]);
			for (const { id: one } of await b.issues()) ok(await b.retry(one));
			await b.sync();
			const fresh = await w.fresh();
			expect(await balanceOf(fresh, w.id.cash), at).toBe("900");
			for (const [stored, byLegs] of Object.values(await books(fresh)))
				expect(stored, at).toBe(byLegs);
		}
	});

	/** B renamed an expense and A never heard of it; then the server is restored, A does something and the head is damaged. */
	async function renamedAndLost(
		w: World,
		[a, b]: readonly [Phone, Phone],
		id: string,
		does: () => Promise<unknown>,
	) {
		await a.sync();
		await b.sync();
		const backup = await w.pulled();
		const cab = { id, title: "Cab", amount: "100", currency: "ARS" };
		ok(await b.do("expenses.update", { ...cab, date: "2026-12-24" }));
		await b.sync();
		await w.restore(backup);
		await a.sync();
		await does();
		await a.sync();
		await w.backend.damage(headId(p, w.keys));
		await b.sync();
	}
	async function headBack(w: World, [a, b]: readonly [Phone, Phone]) {
		await a.sync();
		await a.discard(headId(p, w.keys));
		await a.sync();
		await b.sync();
	}
	const listedIn = async (phone: Phone) =>
		(await phone.issues()).flatMap((i) =>
			i.kind === "set_aside"
				? [i.rows.map((r) => `${r.change} ${r.table}`).sort()]
				: [],
		);

	it("an entry somebody deleted and took back has a leg of another id: a kept title moves its money no second time", async () => {
		// By hand: cash 1000 less 100 for the taxi, once.
		for (const when of ["before B hears", "after B heard of the deletion"]) {
			const w = await newWorld();
			const phones = (await w.phones(2)) as [Phone, Phone];
			const [a, b] = phones;
			const id = await buy(w, a, "Taxi", "100");
			let token = "";
			const back = async () => ok(await a.do("expenses.undo", { token }));
			await renamedAndLost(w, phones, id, async () => {
				const gone = await a.do("expenses.delete", { params: { id } });
				token = ok<{ undo: string }>(gone).undo;
				if (when === "before B hears") await back();
			});
			if (when !== "before B hears") {
				await back();
				await a.sync();
			}
			await headBack(w, phones);
			expect(await listedIn(b), when).toEqual([["edited Expense"]]);
			for (const { id: one } of await b.issues()) ok(await b.retry(one));
			await b.sync();
			const fresh = await w.fresh();
			expect(await titles(fresh), when).toEqual(["Cab", "Lunch"]);
			expect(await balanceOf(fresh, w.id.cash), when).toBe("900");
			for (const [stored, byLegs] of Object.values(await books(fresh)))
				expect(stored, when).toBe(byLegs);
		}
	});

	it("an expense and its leg that somebody deleted go without a word where nobody changed it", async () => {
		const w = await newWorld();
		const phones = (await w.phones(2)) as [Phone, Phone];
		const [a, b] = phones;
		const id = await buy(w, a, "Taxi", "100");
		await a.sync();
		// B renames another one, which is all it has to ask.
		await renamedAndLost(w, phones, w.id.lunch, async () =>
			ok(await a.do("expenses.delete", { params: { id } })),
		);
		await headBack(w, phones);
		expect(await listedIn(b)).toEqual([["edited Expense"]]);
		expect(await titles(b)).toEqual(["Lunch"]);
		expect(await balanceOf(b, w.id.cash)).toBe("1000");
	});

	it("an entry that goes back over its damaged deletion brings its leg and its money, and goes whole with whoever deleted it (seed 13300904)", async () => {
		// By hand: cash 1000, and 900 with the taxi.
		for (const does of ["nothing", "has a Keep on its way"]) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const backup = await w.pulled();
			const id = await buy(w, b, "Taxi", "100");
			await b.sync();
			if (does !== "nothing") {
				const keep = async () => {
					const [choice] = await b.issues();
					return ok<{ undo: string }>(await b.retry(`${choice?.id}`)).undo;
				};
				await w.restore(backup);
				await b.sync();
				const token = await keep();
				await b.sync();
				// Taken back and kept once more, and neither is sent before the deletion.
				ok(await b.do("sync.undo", { token }));
				await keep();
			}
			await a.sync();
			ok(await a.do("expenses.delete", { params: { id } }));
			await a.sync();
			await w.backend.damage(recordId(p, w.keys, "Expense", id));
			await b.sync();
			const legs = async (phone: Phone) =>
				Object.values(await phone.rows()).filter(
					({ table, row }) => table === "AccountLeg" && row.expenseId === id,
				).length;
			expect(await titles(b), does).toEqual(["Lunch", "Taxi"]);
			expect(await legs(b), does).toBe(1);
			expect(await balanceOf(b, w.id.cash), does).toBe("900");
			expect(await kinds(b), does).toContain("check_balance");
			await a.sync();
			await b.sync();
			for (const phone of [a, b, await w.fresh()]) {
				expect(await titles(phone), does).toEqual(["Lunch"]);
				expect(await legs(phone), does).toBe(0);
				expect(await balanceOf(phone, w.id.cash), does).toBe("1000");
			}
		}
	});

	it("an account that a second restore took comes back with the balance it had before a leg that waited (seed 13501666)", async () => {
		for (const isTwice of [false, true]) {
			// By hand: New is opened with 15 and the taxi takes 14, so it holds 1.
			const w = await newWorld();
			const phones = (await w.phones(2)) as [Phone, Phone];
			const [a, b] = phones;
			const none = await w.pulled();
			const more = { name: "New", balance: "15" };
			const card = ok<{ id: string }>(await a.do("accounts.create", more)).id;
			const taxi = { ...spend(w, "Taxi", "14"), accountId: card };
			const made = await a.do("expenses.create", taxi);
			const { id } = ok<{ expense: { id: string } }>(made).expense;
			await renamedAndLost(w, phones, id, async () =>
				ok(await a.do("expenses.delete", { params: { id } })),
			);
			await w.restore(none);
			if (isTwice) {
				// Heard of under a damaged head first.
				await w.backend.damage(headId(p, w.keys));
				await b.sync();
				await w.restore(none);
			}
			await b.sync();
			const of = async () =>
				(await b.issues()).flatMap((i) =>
					i.kind === "set_aside" && i.rows.some((r) => r.rowId === id)
						? [i]
						: [],
				);
			const [choice, ...others] = await of();
			expect(others).toEqual([]);
			ok(await b.retry(`${choice?.id}`));
			expect(await balanceOf(b, card)).toBe("1");
			await b.sync();
			const fresh = await w.fresh();
			expect(await balanceOf(fresh, card)).toBe("1");
			expect((await books(fresh, { [card]: 15 }))[card]).toEqual([1, 1]);
		}
	});

	it("the word that a balance is right counts for the one the person saw only, also when a task heard of a restore meanwhile (seed 14101605)", async () => {
		// By hand: cash 1000 is asked about, and holds 1018 with the 18 moved in.
		// The restore takes the move and leaves 1018, which nobody said is right.
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		await w.backend.damage(cashIn(w), { raised: true });
		const backup = await w.pulled();
		const other = await w.fresh();
		await other.discard(cashIn(w));
		await other.sync();
		for (const phone of [b, b, a]) await phone.sync();
		const some = { from: w.id.bank, to: w.id.cash, amount: "18" };
		ok(await a.do("transfers.create", some));
		for (const phone of [a, b]) await phone.sync();
		const listed = async () =>
			(await b.issues()).flatMap((i) =>
				i.kind === "check_balance" ? [i] : [],
			);
		const [seen] = await listed();
		expect(await balanceOf(b, w.id.cash)).toBe("1018");
		await w.restore(backup);
		await (await b.second()).sync();
		const say = (of?: string) =>
			b.store.discard(cashIn(w), "check_balance", of);
		// None at all is no word either.
		expect(await say()).toBe("changed_since");
		expect(await say(seen?.seen)).toBe("changed_since");
		const [now, ...more] = await listed();
		expect(more).toEqual([]);
		expect(now?.seen).not.toBe(seen?.seen);
		// The move is back, and so is the question.
		for (const i of await b.issues())
			if (i.kind === "set_aside") ok(await b.retry(i.id));
		await b.sync();
		expect(await balanceOf(b, w.id.cash)).toBe("1036");
		expect(await asked(await w.fresh())).toEqual([w.id.cash]);
		// A word on what is listed now is taken.
		const [last] = await listed();
		expect(await say(last?.seen)).toBe("done");
		await b.sync();
		expect(await asked(await w.fresh())).toEqual([]);
	});

	it("the word on a balance does not stand once another phone puts a leg back that was given up when it was said (seed 18002352)", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		await buy(w, b, "Taxi", "19");
		await b.sync();
		await a.sync();
		const [leg] =
			Object.entries(await b.rows()).find(
				([, { table }]) => table === "AccountLeg",
			) ?? [];
		const account = (await b.rows())[cashIn(w)] as object;
		await w.put({ [cashIn(w)]: { ...account, check: true } });
		await w.backend.damage(leg as string);
		await a.wipeCache();
		for (let n = 0; n < 2; n++) await a.sync();
		await a.discard(leg as string);
		await a.sync();
		// Said here, and not sent yet when B, which has the leg, wakes.
		expect(await a.discard(cashIn(w))).toBe("done");
		for (let n = 0; n < 2; n++) await b.sync();
		for (let n = 0; n < 2; n++) await a.sync();
		expect(await kinds(a)).toEqual(["check_balance"]);
		// Said of what is there now, it stands.
		expect(await a.discard(cashIn(w))).toBe("done");
		for (const phone of [a, b, a]) await phone.sync();
		for (const phone of [a, b]) expect(await kinds(phone)).toEqual([]);
		expect((await books(a))[w.id.cash]).toEqual([981, 981]);
	});

	it("what is listed of a balance changes with what the account holds, counts or has in it, and with nothing else", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		await buy(w, a, "Taxi", "100");
		await a.sync();
		await w.backend.damage(cashIn(w));
		await a.sync();
		const row = Object.values(await a.rows());
		const cash = row.find((r) => r.row.id === w.id.cash)?.row as object;
		const leg = row.find((r) => r.table === "AccountLeg")?.row as object;
		const seen = async (table: string, id: string, now: object) => {
			const record = recordId(p, w.keys, table, id);
			const more = table === "AssetAccount" && { check: true };
			await w.put({ [record]: { table, row: now, ...more } } as never);
			await a.sync();
			const all = await a.issues();
			return all.flatMap((i) =>
				i.kind === "check_balance" ? [i.seen] : [],
			)[0];
		};
		const cashOf = (now: object) =>
			seen("AssetAccount", w.id.cash, { ...cash, ...now });
		const legOf = (now: object) =>
			seen("AccountLeg", `${(leg as { id: string }).id}`, { ...leg, ...now });
		const first = await cashOf({});
		expect(await cashOf({ name: "Wallet" })).toBe(first);
		expect(await cashOf({ balance: "901" })).not.toBe(first);
		expect(await cashOf({ countedUnits: "5" })).not.toBe(first);
		expect(await cashOf({})).toBe(first);
		expect(await legOf({ amount: "-99" })).not.toBe(first);
		expect(await legOf({})).toBe(first);
	});

	it("an edit that a restore took is listed also when others had written the row anew before the head could be read again (seed 13400976)", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const id = await buy(w, a, "Taxi", "100");
		await a.sync();
		await b.sync();
		const backup = await w.pulled();
		const taxi = { id, title: "Taxi", currency: "ARS", date: "2026-12-24" };
		ok(await b.do("expenses.update", { ...taxi, amount: "150" }));
		await b.sync();
		await w.restore(backup);
		await a.sync();
		await buy(w, a, "Tea", "1");
		await a.sync();
		const head = headId(p, w.keys);
		await w.backend.damage(head);
		// B hears of the restore, and can't say yet what the vault is.
		await b.sync();
		await a.sync();
		await a.discard(head);
		for (const title of ["Cab", "Ride"]) {
			ok(await a.do("expenses.update", { ...taxi, amount: "100", title }));
			await a.sync();
		}
		await b.sync();
		expect(await titleOf(b, id)).toBe("Ride");
		expect(await listedIn(b)).toEqual([["edited Expense"]]);
		for (const { id: one } of await b.issues()) ok(await b.retry(one));
		await b.sync();
		const row = (await (await w.fresh()).rows())[
			recordId(p, w.keys, "Expense", id)
		]?.row;
		expect([row?.title, row?.amount]).toEqual(["Ride", "150"]);
	});

	it("an entry comes back with its leg by whatever way it goes over a deletion nobody here could read, and its money with it", async () => {
		// By hand: cash 1000 less 100 for the taxi is 900, and the person is asked.
		// Where the deletion of the leg went back as a copy too, nobody knows whether
		// that had put the 100 back: the leg comes, and cash is asked about at 1000. A
		// choice that is kept moves the money at the person's word.
		for (const how of [
			"the person puts it back",
			"the person puts it back after a restart",
			"the person puts it back after a look at the whole vault",
			"the person puts it back once the leg's deletion was damaged as well",
			"another phone gave it up",
			"by itself, once the head can be read",
			"kept after a restore",
		]) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const backup = await w.pulled();
			const id = await buy(w, a, "Taxi", "100");
			await a.sync();
			await b.sync();
			const [leg] = await legOf(b, id);
			ok(await a.do("expenses.delete", { params: { id } }));
			await a.sync();
			const [entry, head] = [
				recordId(p, w.keys, "Expense", id),
				headId(p, w.keys),
			];
			const isHead = how.startsWith("by itself");
			await w.backend.damage(entry, isHead ? {} : { key: true });
			if (isHead) await w.backend.damage(head);
			// The deletion of the leg is taken in while the entry waits.
			for (let n = 0; n < 2; n++) await b.sync();
			if (how.startsWith("the person")) {
				if (how.endsWith("restart")) await b.restart();
				if (how.endsWith("vault")) await b.retry(entry);
				if (how.endsWith("well")) await w.backend.damage(leg, { key: true });
				for (let n = 0; n < 3; n++) await b.sync();
				expect((await about(b, entry)).discarding, how).toBe("puts_back");
				await b.discard(entry);
				// At once, and not only when it is sent.
				const isWell = how.endsWith("well");
				const cash = isWell ? "1000" : "900";
				expect(await balanceOf(b, w.id.cash), how).toBe(cash);
				expect(await kinds(b), how).toContain("check_balance");
				for (let n = 0; n < 2; n++) await b.sync();
				if (isWell) await b.discard(leg);
			} else if (how.startsWith("another")) {
				const c = await w.fresh();
				await c.discard(entry);
				await c.sync();
			} else if (isHead) await b.discard(head);
			else {
				await w.restore(backup);
				await b.sync();
				expect(await listedIn(b), how).toEqual([
					["added AccountLeg", "added Expense"],
				]);
				for (const { id: one } of await b.issues()) ok(await b.retry(one));
			}
			for (let n = 0; n < 2; n++) await b.sync();
			const isKept = how.startsWith("kept");
			for (const phone of [b, await w.fresh()]) {
				expect(await titles(phone), how).toEqual(["Lunch", "Taxi"]);
				const legs = Object.values(await phone.rows()).filter(
					({ table, row }) => table === "AccountLeg" && row.expenseId === id,
				);
				expect(legs, how).toHaveLength(1);
				const cash = await balanceOf(phone, w.id.cash);
				expect(cash, how).toBe(how.endsWith("well") ? "1000" : "900");
				expect((await kinds(phone)).includes("check_balance"), how).toBe(
					!isKept,
				);
			}
			if (isKept) continue;
			// Whoever has the deletions takes both out again.
			for (const phone of [a, b, a, b]) await phone.sync();
			for (const phone of [a, b, await w.fresh()]) {
				expect(await titles(phone), how).toEqual(["Lunch"]);
				const rows = Object.values(await phone.rows());
				expect(rows.filter((r) => r.table === "AccountLeg")).toEqual([]);
				expect(await balanceOf(phone, w.id.cash), how).toBe("1000");
				expect(await kinds(phone), how).toEqual(["check_balance"]);
			}
		}
	});

	it.each(["its entry can be read", "somebody wrote it anew"])(
		"a deleted leg forgets what it was once %s, so it never comes back alone",
		async (when) => {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const id = await buy(w, a, "Taxi", "100");
			await a.sync();
			await b.sync();
			const [leg, was] = await legOf(b, id);
			ok(await a.do("expenses.delete", { params: { id } }));
			await a.sync();
			const good = await w.pulled();
			const entry = recordId(p, w.keys, "Expense", id);
			await w.backend.damage(entry, { key: true });
			await b.sync();
			const had = async () =>
				(await b.cache().entries("record:")).filter(
					([, text]) => JSON.parse(text).had,
				).length;
			expect(await had()).toBe(1);
			if (when === "somebody wrote it anew") {
				const row = was?.row;
				await w.put({ [leg]: { table: "AccountLeg", row } } as never);
				await b.sync();
				expect(await had()).toBe(0);
				return;
			}
			await w.restore(good);
			await b.retry(entry);
			for (let n = 0; n < 2; n++) await b.sync();
			expect(await had()).toBe(0);
			expect(await titles(b)).toEqual(["Lunch"]);
			await agree(w, a, b);
		},
	);

	it("a leg that went by itself stays away when its entry goes back over a damaged version", async () => {
		for (const how of ["its account is gone", "the entry has another"]) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const more = { name: "Old card", balance: "500" };
			const card = ok<{ id: string }>(await a.do("accounts.create", more)).id;
			const taxi = { ...spend(w, "Taxi", "100"), accountId: card };
			const made = await a.do("expenses.create", taxi);
			const { id } = ok<{ expense: { id: string } }>(made).expense;
			await a.sync();
			await b.sync();
			ok(await a.do("expenses.update", { ...taxi, id, title: "Cab" }));
			if (how === "its account is gone")
				ok(await a.do("accounts.delete", { id: card }));
			else {
				const gone = await a.do("expenses.delete", { params: { id } });
				const { undo: token } = ok<{ undo: string }>(gone);
				ok(await a.do("expenses.undo", { token }));
			}
			await a.sync();
			await w.backend.damage(recordId(p, w.keys, "Expense", id));
			await b.sync();
			const rows = Object.values(await b.rows());
			const legs = rows.filter((r) => r.table === "AccountLeg");
			const isGone = how === "its account is gone";
			expect(legs, how).toHaveLength(isGone ? 0 : 1);
			expect(await titles(b), how).toEqual(["Lunch", "Taxi"]);
			const own = await books(b, { [card]: 500 });
			for (const [stored, byLegs] of Object.values(own))
				expect(stored, how).toBe(byLegs);
		}
	});

	it("an account somebody deleted stays deleted when the title of an expense from it is kept", async () => {
		const w = await newWorld();
		const phones = (await w.phones(2)) as [Phone, Phone];
		const [a, b] = phones;
		const more = { name: "Old card", balance: "500" };
		const card = ok<{ id: string }>(await a.do("accounts.create", more)).id;
		const taxi = { ...spend(w, "Taxi", "100"), accountId: card };
		const made = await a.do("expenses.create", taxi);
		const { id } = ok<{ expense: { id: string } }>(made).expense;
		await renamedAndLost(w, phones, id, async () =>
			ok(await a.do("accounts.delete", { id: card })),
		);
		await headBack(w, phones);
		expect(await listedIn(b)).toEqual([["edited Expense"]]);
		for (const { id: one } of await b.issues()) ok(await b.retry(one));
		await b.sync();
		const fresh = await w.fresh();
		expect(await titles(fresh)).toEqual(["Cab", "Lunch"]);
		expect(Object.keys(await books(fresh))).not.toContain(card);
		expect(await balanceOf(fresh, w.id.cash)).toBe("1000");
	});

	it("a new phone that cannot read the head shows every record it could open as possibly incomplete, sends nothing, and goes on once the head is back", async () => {
		for (const how of ["damaged", "of a newer app"]) {
			const w = await newWorld();
			const [a] = await w.phones(1);
			const head = headId(p, w.keys);
			const taxi = await buy(w, a, "Taxi", "100");
			await a.sync();
			const good = await w.pulled();
			if (how === "damaged") await w.backend.damage(head);
			else
				await w.restore(
					good.map((r) =>
						r.id === head ? { ...r, ciphertext: later(w, r.version) } : r,
					),
				);
			const b = w.phone();
			b.faults.writes = async () => expect.unreachable();
			await b.restart();
			// Nothing pulled yet: not a vault with something missing.
			expect(await b.store.isPartial(), how).toBe(false);
			for (let n = 0; n < 2; n++) {
				expect(await b.sync(), how).toMatchObject({ sent: 0 });
				expect(await b.store.isPartial(), how).toBe(true);
				expect(await b.rows()).toEqual(await a.rows());
				expect(await titleOf(b, taxi), how).toBe("Taxi");
				expect(await balanceOf(b, w.id.cash)).toBe("900");
				expect(await kinds(b)).toEqual([
					how === "damaged" ? "altered" : "unreadable",
				]);
				expect(await b.do("categories.update", {})).toMatchObject({
					error: { code: "not_ready" },
				});
				expect(await b.store.period.raiseHead()).toBe(false);
				expect(await receipt(b)).toBeNull();
				await b.restart();
			}
			if (how === "damaged") {
				await a.sync();
				await a.sync();
				await a.discard(head);
				await a.sync();
			} else await w.restore(good);
			b.faults.writes = undefined;
			// More than a page, over rows it has shown already.
			expect(await titleOf(b, taxi)).toBe("Taxi");
			const more: string[] = [];
			for (let n = 0; n < 4; n++) more.push(await buy(w, a, `More ${n}`, "1"));
			await a.sync();
			expect(await b.sync(), how).toMatchObject({ status: "ok", issues: 0 });
			for (const [n, id] of more.entries())
				expect(await titleOf(b, id), how).toBe(`More ${n}`);
			expect(await b.store.isPartial(), how).toBe(false);
			await buy(w, b, "Tea", "50");
			expect(await b.sync()).toMatchObject({ sent: 1 });
			await agree(w, a, b);
			expect(await titles(a)).toHaveLength(7);
		}
	});

	it("a phone that lost its rows shows what it can too, whatever it knew of the head before it was damaged", async () => {
		for (const how of [
			"cleared after a restore",
			"cut off in its first pull",
		]) {
			const w = await newWorld();
			const [a] = await w.phones(1);
			const head = headId(p, w.keys);
			const backup = await w.pulled();
			let phone = a;
			if (how === "cleared after a restore") {
				await buy(w, a, "Taxi", "100");
				await a.sync();
				await w.restore(backup);
				await a.wipeCache();
				await a.sync();
				expect(await kinds(a)).toEqual(["older"]);
				// The person has not decided: nothing older is shown.
				expect(await a.store.isPartial()).toBe(false);
			} else {
				phone = w.phone();
				let calls = 0;
				phone.faults.changes = async (q) => {
					if (++calls > 1) throw new Error("offline");
					const page = await w.vault.changes(q);
					const own = backup.filter((r) => r.id === head);
					return { ...page, records: [...own, ...page.records] };
				};
				await phone.restart();
				expect(await phone.sync()).toMatchObject({ status: "offline" });
				phone.faults.changes = undefined;
			}
			// Under the version it has read, it would still add up.
			await w.backend.damage(head, { raised: true });
			for (let n = 0; n < 3; n++) await phone.sync();
			expect(await phone.store.isPartial(), how).toBe(true);
			expect(await titleOf(phone, w.id.lunch), how).toBe("Lunch");
			// It has nothing it could vouch for the vault with.
			expect((await about(phone, head)).discarding, how).toBe("refused");
			// Nor is what it shows gone while more is on its way.
			let calls = 0;
			phone.faults.changes = async (q) => {
				if (++calls > 1) throw new Error("offline");
				return { ...(await w.vault.changes(q)), hasMore: true };
			};
			expect(await phone.sync()).toMatchObject({ status: "offline" });
			expect(await phone.store.isPartial(), how).toBe(true);
			expect(await titleOf(phone, w.id.lunch), how).toBe("Lunch");
		}
	});

	it("half a pull under a head that cannot be read is not shown yet", async () => {
		const w = await newWorld();
		await w.phones(1);
		const head = headId(p, w.keys);
		await w.backend.damage(head);
		const all = await w.pulled();
		const phone = w.phone();
		let calls = 0;
		phone.faults.changes = async () => {
			if (++calls > 1) throw new Error("offline");
			const first = all.filter((r) => r.id === head);
			return {
				records: [...first, ...all.slice(0, 3)],
				cursor: "",
				hasMore: true,
			};
		};
		await phone.restart();
		expect(await phone.sync()).toMatchObject({ status: "offline" });
		expect(await phone.store.isPartial()).toBe(false);
		phone.faults.changes = undefined;
		await phone.wipeCache();
		await phone.sync();
		expect(await phone.store.isPartial()).toBe(true);
	});

	it("a vault with records and no head at all is shown as possibly incomplete once every look was in vain; an empty one is not", async () => {
		const w = await newWorld();
		const empty = await w.fresh();
		expect(await empty.store.isPartial()).toBe(false);
		expect(
			await empty.store.read({ route: ["expenses", "get"], input: {} }),
		).toMatchObject({ error: { code: "not_ready" } });
		await w.upload();
		const phone = w.phone();
		phone.faults.changes = async (q) => {
			const page = await w.vault.changes(q);
			const head = headId(p, w.keys);
			return { ...page, records: page.records.filter((r) => r.id !== head) };
		};
		phone.faults.writes = async () => expect.unreachable();
		await phone.restart();
		for (let n = 0; n < 2; n++) {
			expect(await phone.sync()).toMatchObject({ status: "syncing", sent: 0 });
			expect(await phone.store.isPartial()).toBe(true);
			expect(await titleOf(phone, w.id.lunch)).toBe("Lunch");
			expect(await phone.do("categories.update", {})).toMatchObject({
				error: { code: "not_ready" },
			});
			expect(await receipt(phone)).toBeNull();
		}
		// It was only behind.
		phone.faults.changes = phone.faults.writes = undefined;
		expect(await phone.sync()).toMatchObject({ status: "ok", issues: 0 });
		expect(await phone.store.isPartial()).toBe(false);
		await agree(w, phone);
	});

	it("an expense that was stored under a lost head and deleted by another phone does not come back", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const head = headId(p, w.keys);
		const tea = await buy(w, b, "Tea", "50");
		b.faults.writes = async (batch) => {
			b.faults.writes = undefined;
			await w.vault.writes(batch);
			throw new Error("the connection dropped");
		};
		await b.sync();
		await w.backend.damage(head);
		for (let n = 0; n < 2; n++) await a.sync();
		await a.discard(head);
		ok(await a.do("expenses.delete", { params: { id: tea } }));
		await a.sync();
		expect(await b.sync()).toMatchObject({ sent: 1, issues: 0 });
		expect(await titles(await w.fresh())).toEqual(["Lunch"]);
		expect(await balanceOf(b, w.id.cash)).toBe("1000");
	});

	it("an expense that was stored under a lost head and given up as unreadable comes back from the phone that made it", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const head = headId(p, w.keys);
		const tea = await buy(w, b, "Tea", "50");
		const id = recordId(p, w.keys, "Expense", tea);
		b.faults.writes = async (batch) => {
			b.faults.writes = undefined;
			await w.vault.writes(batch);
			throw new Error("the connection dropped");
		};
		await b.sync();
		await w.backend.damage(head);
		await w.backend.damage(id);
		for (let n = 0; n < 2; n++) await a.sync();
		await a.discard(head);
		await a.sync();
		await a.discard(id);
		await a.sync();
		// Its leg is still there and shows that it was stored: it is not booked again.
		for (const phone of [b, a, b]) await phone.sync();
		// The question is of when A gave it up; nothing says that it is settled.
		for (const phone of [a, b, await w.fresh()]) {
			expect(await kinds(phone)).toEqual(["check_balance"]);
			expect(await titles(phone)).toEqual(["Lunch", "Tea"]);
			expect(await balanceOf(phone, w.id.cash)).toBe("950");
		}
	});

	it("a delete that was stored under a lost head is not refused as if it had failed", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const head = headId(p, w.keys);
		ok(await b.do("expenses.delete", { params: { id: w.id.lunch } }));
		b.faults.writes = async (batch) => {
			b.faults.writes = undefined;
			await w.vault.writes(batch);
			throw new Error("the connection dropped");
		};
		await b.sync();
		await w.backend.damage(head);
		for (let n = 0; n < 2; n++) await a.sync();
		await a.discard(head);
		await a.sync();
		expect(await b.sync()).toMatchObject({ sent: 1, issues: 0 });
		expect(await titles(b)).toEqual([]);
	});

	it("a delete that was stored under a lost head and taken back since brings the expense back", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const head = headId(p, w.keys);
		const tea = await buy(w, b, "Tea", "50");
		await b.sync();
		const { undo } = ok<{ undo: string }>(
			await b.do("expenses.delete", { params: { id: tea } }),
		);
		b.faults.writes = async (batch) => {
			b.faults.writes = undefined;
			await w.vault.writes(batch);
			throw new Error("the connection dropped");
		};
		await b.sync();
		ok(await b.do("expenses.undo", { token: undo }));
		await w.backend.damage(head);
		for (let n = 0; n < 2; n++) await a.sync();
		await a.discard(head);
		await a.sync();
		for (let n = 0; n < 2; n++) await b.sync();
		const fresh = await w.fresh();
		expect(await titles(fresh)).toEqual(["Lunch", "Tea"]);
		expect(await balanceOf(fresh, w.id.cash)).toBe("950");
	});

	it("an account whose own copy is damaged is only told right once that is settled", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		await buy(w, a, "Taxi", "100");
		await a.sync();
		await w.backend.damage(cashIn(w));
		for (let n = 0; n < 2; n++) await b.sync();
		expect(await asked(b)).toEqual([w.id.cash]);
		// Under a head nobody can read either, nothing goes back by itself.
		const head = headId(p, w.keys);
		const c = await w.fresh();
		await c.discard(cashIn(w));
		await c.sync();
		for (const id of [cashIn(w), head]) await w.backend.damage(id);
		for (let n = 0; n < 2; n++) await b.sync();
		const mark = async () =>
			(await b.issues()).flatMap((i) =>
				i.kind === "check_balance" ? [i.discarding] : [],
			);
		expect((await kinds(b)).sort()).toEqual([
			"altered",
			"altered",
			"check_balance",
		]);
		expect(await mark()).toEqual(["refused"]);
		await b.discard(head);
		for (let n = 0; n < 2; n++) await b.sync();
		expect(await mark()).toEqual(["confirms"]);
		await b.discard(cashIn(w));
		await b.sync();
		expect(await mark()).toEqual([]);
	});

	it("of two uploads in doubt under a lost head, the stored one is not sent twice and the other one still goes", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const head = headId(p, w.keys);
		const before = await w.pulled();
		await buy(w, b, "Tea", "50");
		b.faults.writes = async (batch) => {
			await w.vault.writes(batch);
			throw new Error("the connection dropped");
		};
		await b.sync();
		// The next one has the first in it again, and more, and never gets there.
		await buy(w, b, "Taxi", "100");
		await rename(w, b, "Dinner");
		const { changes } = w.vault;
		const old = await w.pulled();
		b.faults.changes = async () => ({
			records: before,
			cursor: "",
			hasMore: false,
		});
		b.faults.writes = async () => {
			throw new Error("offline");
		};
		await b.sync();
		expect(old).toHaveLength(before.length + 2);
		b.faults.writes = undefined;
		b.faults.changes = changes;
		await w.backend.damage(head);
		await a.sync();
		await a.sync();
		await a.discard(head);
		await a.sync();
		expect(await b.sync()).toMatchObject({ issues: 0 });
		expect(await titles(await w.fresh())).toEqual(["Dinner", "Taxi", "Tea"]);
		expect(await balanceOf(b, w.id.cash)).toBe("850");
	});

	it("of two uploads in doubt under a lost head the one that wrote more is the stored one, wherever the app dies: an undo that never got there still goes", async () => {
		for (let crashIn = 0; crashIn < 18; crashIn++) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const head = headId(p, w.keys);
			const before = await w.pulled();
			await rename(w, b, "Dinner");
			const { undo } = ok<{ undo: string }>(
				await b.do("expenses.create", spend(w, "Tea", "50")),
			);
			b.faults.writes = async (batch) => {
				await w.vault.writes(batch);
				throw new Error("the connection dropped");
			};
			await b.sync();
			// The next one has the first in it again, and takes the tea back.
			ok(await b.do("expenses.undo", { token: undo }));
			const { changes } = w.vault;
			b.faults.changes = async () => ({
				records: before,
				cursor: "",
				hasMore: false,
			});
			b.faults.writes = async () => {
				throw new Error("offline");
			};
			await b.sync();
			b.faults.writes = undefined;
			b.faults.changes = changes;
			await w.backend.damage(head);
			await a.sync();
			await a.sync();
			await a.discard(head);
			await a.sync();
			b.faults.crashIn = crashIn;
			await b.sync().catch(() => undefined);
			b.faults.crashIn = undefined;
			await b.restart();
			await b.sync();
			expect(await b.issues(), String(crashIn)).toEqual([]);
			const fresh = await w.fresh();
			expect(await titles(fresh), String(crashIn)).toEqual(["Dinner"]);
			expect(await balanceOf(fresh, w.id.cash)).toBe("1000");
		}
	}, 120_000);

	it("an account this phone cannot read is not written over, and asks for its balance when an older copy goes back", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const input = { from: w.id.cash, to: w.id.bank, amount: "100" };
		ok(await b.do("transfers.create", input));
		await b.sync();
		await w.backend.damage(cashIn(w), { key: true });
		await a.sync();
		const tea = () => a.do("expenses.create", spend(w, "Tea", "5"));
		expect(await tea()).toMatchObject({ error: { code: "record_unreadable" } });
		await a.discard(cashIn(w));
		ok(await tea());
		await a.sync();
		await b.sync();
		for (const phone of [a, b]) expect(await asked(phone)).toEqual([w.id.cash]);
		await type(w, b, "895");
		await settled(w, b, a);
	});

	it("a write of this phone whose stored copy is damaged is put back from what it sent, also when the vault comes page by page", async () => {
		for (const isCleared of [false, true]) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const taxi = await buy(w, a, "Taxi", "100");
			const id = recordId(p, w.keys, "Expense", taxi);
			a.faults.writes = async (batch) => {
				a.faults.writes = undefined;
				await w.vault.writes(batch);
				await w.backend.damage(id);
				throw new Error("the connection dropped");
			};
			await a.sync();
			if (isCleared) {
				w.backend.pageSize = 1;
				await a.wipeCache();
			}
			for (let n = 0; n < 3; n++) await a.sync();
			expect(await a.issues()).toEqual([]);
			await agree(w, a, b);
			expect(await titles(b)).toEqual(["Lunch", "Taxi"]);
			expect(await balanceOf(b, w.id.cash)).toBe("900");
		}
	});

	it("a leg that comes back after it was given up moves no balance and asks for it, also when the balance was typed meanwhile", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const taxi = await buy(w, a, "Taxi", "100");
		await a.sync();
		const [leg] = await legOf(a, taxi);
		await w.backend.damage(leg);
		const fresh = await w.fresh();
		await fresh.discard(leg);
		await fresh.sync();
		await type(w, fresh, "750");
		await fresh.sync();
		await a.sync();
		await fresh.sync();
		expect((await legOf(fresh, taxi))[1]?.row.amount).toBe("-100");
		for (const phone of [a, fresh]) {
			expect(await balanceOf(phone, w.id.cash)).toBe("750");
			expect(await asked(phone)).toEqual([w.id.cash]);
		}
		await fresh.discard(cashIn(w));
		await settled(w, fresh, a);
		expect(await balanceOf(a, w.id.cash)).toBe("750");
	});

	it("an account and a leg damaged together: an older account that went on is marked again when the phone with the leg wakes", async () => {
		for (const isTyped of [false, true]) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const taxi = await buy(w, a, "Taxi", "67");
			await a.sync();
			await w.backend.damage((await legOf(a, taxi))[0]);
			await w.backend.damage(cashIn(w));
			await b.sync();
			if (isTyped) await type(w, b, "1000");
			await buy(w, b, "Tea", "5");
			await b.sync();
			expect(await asked(b)).toEqual(isTyped ? [] : [w.id.cash]);
			await a.sync();
			await b.sync();
			for (const phone of [a, b]) {
				expect(await balanceOf(phone, w.id.cash)).toBe("995");
				expect(await asked(phone)).toEqual([w.id.cash]);
				expect(await receipt(phone)).toBeNull();
			}
			await type(w, a, "928");
			await settled(w, a, b);
		}
	});

	it("a damaged leg does not stay behind when its expense was deleted meanwhile", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const taxi = await buy(w, a, "Taxi", "100");
		await a.sync();
		await b.sync();
		const [leg] = await legOf(a, taxi);
		await w.backend.damage(leg);
		// Deleted by a newer app that did not wait for the leg.
		const expense = recordId(p, w.keys, "Expense", taxi);
		await w.put({
			[expense]: { table: "Expense", id: taxi, deleted: true },
		});
		for (let n = 0; n < 2; n++) await a.sync();
		await b.sync();
		for (const phone of [a, b]) {
			expect((await phone.rows())[leg]).toBeUndefined();
			expect(await asked(phone)).toEqual([w.id.cash]);
		}
		await type(w, b, "1000");
		await settled(w, b, a);
	});

	it("a vault that is known to lack something is marked as possibly incomplete on an old phone too, which still writes", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const head = headId(p, w.keys);
		const tea = recordId(p, w.keys, "Expense", await buy(w, b, "Tea", "1"));
		await b.sync();
		a.faults.changes = async (q) => {
			const page = await w.vault.changes(q);
			return { ...page, records: page.records.filter((r) => r.id !== tea) };
		};
		for (let n = 0; n < 2; n++) await a.sync();
		expect(await kinds(a)).toEqual(["withheld"]);
		expect(await a.store.isPartial()).toBe(true);
		await buy(w, a, "Taxi", "1");
		expect(await a.sync()).toMatchObject({ sent: 1 });
		a.faults.changes = undefined;
		await a.retry(head);
		await a.sync();
		expect(await a.store.isPartial()).toBe(false);
		await w.backend.damage(head);
		await a.sync();
		expect(await about(a, head)).toMatchObject({ kind: "altered" });
		expect(await a.store.isPartial()).toBe(true);
		await a.discard(head);
		await a.sync();
		expect(await a.store.isPartial()).toBe(false);
	});

	it("a record nobody here can read marks the rows as possibly incomplete until it is back, given up or not", async () => {
		for (const how of ["damaged", "under a key it lacks", "given up"]) {
			const w = await newWorld();
			const [a] = await w.phones(1);
			const lunch = lunchIn(w);
			await w.backend.damage(lunch, {
				...(how === "under a key it lacks" && { key: true as const }),
			});
			const b = w.phone();
			await b.restart();
			// Not while the rows are still on their way.
			expect(await b.store.isPartial(), how).toBe(false);
			for (let n = 0; n < 2; n++) await b.sync();
			expect(await b.store.isPartial(), how).toBe(true);
			// Only that one is missing: the rest adds up, and the phone writes.
			expect(await b.store.isUnsure(), how).toBe(false);
			await b.restart();
			expect(await b.store.isPartial(), how).toBe(true);
			await buy(w, b, "Tea", "1");
			if (how === "given up") {
				await b.discard(lunch);
				expect(await b.sync()).toMatchObject({ status: "ok", issues: 0 });
				expect(await b.issues()).toEqual([]);
				expect(await b.store.isPartial(), how).toBe(true);
				expect(await (await w.fresh()).store.isPartial(), how).toBe(true);
			}
			// The one with the good copy wakes.
			for (let n = 0; n < 2; n++) await a.sync();
			if (how === "under a key it lacks") {
				expect(await a.store.isPartial(), how).toBe(true);
				await a.discard(lunch);
				await a.sync();
			}
			expect(await a.store.isPartial(), how).toBe(false);
			for (let n = 0; n < 2; n++) await b.sync();
			expect(await titleOf(b, w.id.lunch), how).toBe("Lunch");
			expect(await b.store.isPartial(), how).toBe(false);
		}
	});

	it("half a first pull says nothing of a damaged record in it yet: there is nothing to show beside it", async () => {
		const w = await newWorld();
		await w.phones(1);
		const lunch = lunchIn(w);
		await w.backend.damage(lunch);
		const all = await w.pulled();
		const b = w.phone();
		let calls = 0;
		b.faults.changes = async () => {
			if (++calls > 1) throw new Error("offline");
			const records = all.filter((r) => r.id === lunch);
			return { records, cursor: "", hasMore: true };
		};
		await b.restart();
		expect(await b.sync()).toMatchObject({ status: "offline" });
		expect(await b.store.isPartial()).toBe(false);
		b.faults.changes = undefined;
		await b.wipeCache();
		for (let n = 0; n < 2; n++) await b.sync();
		expect(await b.store.isPartial()).toBe(true);
	});

	it("a damaged record whose good copy this phone shows is no missing one, before it went back either", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		await w.backend.damage(lunchIn(w));
		a.faults.writes = async () => {
			throw new Error("offline");
		};
		await a.sync();
		await a.sync();
		expect(await titleOf(a, w.id.lunch)).toBe("Lunch");
		expect(await a.store.isPartial()).toBe(false);
	});

	/** B has the account from an older copy, with an open question. A, who has the newest, sleeps. */
	async function doubtful() {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		await buy(w, a, "Taxi", "67");
		await a.sync();
		await w.backend.damage(cashIn(w));
		for (let n = 0; n < 2; n++) await b.sync();
		expect(await asked(b)).toEqual([w.id.cash]);
		return { w, a, b };
	}

	it("the question a phone could not send yet survives somebody else's change of the account", async () => {
		const { w, a, b } = await doubtful();
		await buy(w, b, "Tea", "5");
		await b.discard(cashIn(w));
		await b.sync();
		expect(await asked(b)).toEqual([]);
		a.faults.writes = offline;
		await a.sync();
		expect(await asked(a)).toEqual([w.id.cash]);
		await buy(w, b, "Pie", "3");
		await b.sync();
		a.faults.writes = undefined;
		for (const phone of [a, b, a]) await phone.sync();
		for (const phone of [a, b]) {
			expect(await balanceOf(phone, w.id.cash)).toBe("992");
			expect(await asked(phone)).toEqual([w.id.cash]);
			expect(await receipt(phone)).toBeNull();
		}
		await type(w, a, "925");
		await settled(w, a, b);
	});

	it("only the person's own word on the balance settles it: no new name, no closing or reopening, no kept balance", async () => {
		const { w, b } = await doubtful();
		const id = w.id.cash;
		for (const [route, more] of [
			["accounts.update", { name: "Wallet" }],
			["accounts.close", {}],
			["accounts.reopen", {}],
		] as const) {
			ok(await b.do(route, { id, ...more }));
			expect(await asked(b), route).toEqual([id]);
			await b.sync();
			expect(await asked(b), route).toEqual([id]);
			expect(await receipt(b), route).toBeNull();
		}
	});

	it("a balance typed before a restore and kept after it settles no question", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		await type(w, b, "1500");
		await b.sync();
		await w.restore(backup);
		await buy(w, a, "Taxi", "67");
		await a.sync();
		await w.backend.damage(cashIn(w), { key: true });
		for (let n = 0; n < 2; n++) await b.sync();
		const [choice] = (await b.issues()).filter((i) => i.kind === "set_aside");
		await b.discard(cashIn(w));
		for (let n = 0; n < 2; n++) await b.sync();
		expect(await asked(b)).toEqual([w.id.cash]);
		ok(await b.retry(choice?.id as string));
		await b.sync();
		expect(await asked(b)).toEqual([w.id.cash]);
	});

	it("taking a typed balance back asks again, before and after it was sent, also of a figure that was right already and on another phone", async () => {
		for (const balance of ["933", "1000"])
			for (const isSent of [false, true]) {
				const { w, b } = await doubtful();
				const { undo } = await type(w, b, balance);
				const name = `${balance} ${isSent}`;
				if (isSent) {
					await b.sync();
					expect(await asked(b), name).toEqual([]);
				}
				ok(await b.do("accounts.undoBalance", { token: undo }));
				for (let n = 0; n < 2; n++) {
					await b.sync();
					expect(await asked(b), name).toEqual([w.id.cash]);
				}
				const fresh = await w.fresh();
				expect(await asked(fresh), name).toEqual([w.id.cash]);
				expect(await balanceOf(fresh, w.id.cash), name).toBe("1000");
				expect(await receipt(b), name).toBeNull();
			}
	});

	it("a leg kept over one that was given up asks for the balance: it moves it once more", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		const taxi = await buy(w, a, "Taxi", "100");
		await a.sync();
		await b.sync();
		await w.restore(backup);
		await a.sync();
		await b.sync();
		const keep = async (phone: Phone) => {
			for (const issue of await phone.issues())
				if (issue.kind === "set_aside") ok(await phone.retry(issue.id));
		};
		await keep(a);
		await a.sync();
		await w.backend.damage((await legOf(a, taxi))[0]);
		await b.sync();
		await b.discard((await legOf(a, taxi))[0]);
		await b.sync();
		await keep(b);
		// More is spent on it before it is sent.
		await buy(w, b, "Tea", "5");
		await b.sync();
		for (const phone of [b, await w.fresh()])
			expect(await asked(phone)).toEqual([w.id.cash]);
	});

	it("of two issues of one id only the one that was meant is acted on", async () => {
		const { w, b } = await doubtful();
		const cash = cashIn(w);
		const c = await w.fresh();
		await c.discard(cash);
		await c.sync();
		for (const id of [cash, headId(p, w.keys)]) await w.backend.damage(id);
		for (let n = 0; n < 2; n++) await b.sync();
		await b.discard(headId(p, w.keys));
		b.faults.writes = offline;
		for (let n = 0; n < 2; n++) await b.sync();
		const both = (await b.issues()).filter(({ id }) => id === cash);
		expect(both.map((i) => i.kind)).toEqual(["altered", "check_balance"]);
		// It waits for the other one, and says so.
		await expect(b.store.discard(cash, "check_balance")).rejects.toThrow(
			DiscardRefused,
		);
		expect(await b.store.retry(cash, "check_balance")).toMatchObject({
			error: { code: "cannot_retry" },
		});
		expect((await b.issues()).filter(({ id }) => id === cash)).toEqual(both);
		b.faults.writes = undefined;
		for (let n = 0; n < 3; n++) await b.sync();
		expect(await b.store.discard(cash, "altered")).toBe("not_listed");
		expect(await b.store.retry(cash, "altered")).toMatchObject({
			error: { code: "not_listed" },
		});
		expect(await asked(b)).toEqual([w.id.cash]);
		expect(await b.discard(cash)).toBe("done");
		await b.sync();
		expect(await asked(b)).toEqual([]);
	});

	it("an issue that became another one between the look and the call is left alone", async () => {
		const w = await newWorld();
		const [, b] = await w.phones(2);
		const lunch = lunchIn(w);
		await rename(w, b, "Dinner");
		await b.sync();
		await w.backend.damage(lunch);
		const fresh = await w.fresh();
		const looked = await about(fresh, lunch);
		expect(looked).toMatchObject({ kind: "altered", discarding: "gives_up" });
		// The key it is under is said to be missing now, and only the task knows.
		await w.backend.damage(lunch, { key: true });
		await (await fresh.second()).sync();
		expect(await fresh.kindOf(lunch)).toBe(looked.kind);
		expect(await fresh.store.discard(lunch, looked.kind)).toBe("not_listed");
		expect(await fresh.kindOf(lunch)).not.toBe(looked.kind);
		const issues = await fresh.issues();
		expect(await fresh.store.discard(lunch, looked.kind)).toBe("not_listed");
		expect(await fresh.store.retry(lunch, looked.kind)).toMatchObject({
			error: { code: "not_listed" },
		});
		expect(await fresh.issues()).toEqual(issues);
	});

	it("an issue that becomes another one, or is settled, while the call waits for the task to finish is left alone", async () => {
		/** The task syncs and holds the lease; `act` is called meanwhile, and only then the task gets its answer. */
		const whileTaskSyncs = async <T>(
			w: World,
			phone: Phone,
			act: () => Promise<T>,
		): Promise<T> => {
			const task = await phone.second();
			let reached = () => {};
			let go = () => {};
			const isAsking = new Promise<void>((done) => {
				reached = done;
			});
			const gate = new Promise<void>((done) => {
				go = done;
			});
			phone.faults.changes = async (q) => {
				phone.faults.changes = undefined;
				reached();
				await gate;
				return w.vault.changes(q);
			};
			const synced = task.sync();
			await isAsking;
			const answer = act();
			for (let n = 0; n < 5; n++) await w.backend.settle();
			go();
			await synced;
			return answer;
		};
		for (const how of ["discard", "retry"] as const) {
			const w = await newWorld();
			await w.phones(2);
			const lunch = lunchIn(w);
			await w.backend.damage(lunch);
			const fresh = await w.fresh();
			expect(await about(fresh, lunch)).toMatchObject({ kind: "altered" });
			await w.backend.damage(lunch, { key: true });
			const answer = await whileTaskSyncs<unknown>(w, fresh, () =>
				fresh.store[how](lunch, "altered"),
			);
			expect(answer).toEqual(
				how === "discard"
					? "not_listed"
					: { ok: false, error: { code: "not_listed", status: 409 } },
			);
			expect(await about(fresh, lunch)).toMatchObject({ kind: "unreadable" });
			await fresh.sync();
			expect(await versionOf(w, lunch)).toBe(1);
		}
		// Somebody types the balance on another phone, and the task hears of it.
		const { w, b } = await doubtful();
		await b.sync();
		expect(await asked(b)).toEqual([w.id.cash]);
		const c = await w.fresh();
		await type(w, c, "933");
		await c.sync();
		const version = await versionOf(w, cashIn(w));
		const answer = await whileTaskSyncs(w, b, () =>
			b.store.discard(cashIn(w), "check_balance"),
		);
		expect(answer).toBe("not_listed");
		await b.sync();
		expect(await asked(b)).toEqual([]);
		expect(await versionOf(w, cashIn(w))).toBe(version);
	});

	it("an issue another opener dealt with meanwhile is not dealt with again: a choice that was dropped does not come back", async () => {
		for (const how of ["discard", "retry"] as const) {
			const w = await newWorld();
			const [a] = await w.phones(1);
			const backup = await w.pulled();
			await buy(w, a, "Taxi", "100");
			await a.sync();
			await w.restore(backup);
			await a.sync();
			const [choice] = await a.issues();
			const id = choice?.id as string;
			expect(choice?.kind).toBe("set_aside");
			const task = await a.second();
			expect(await task.discard(id, "set_aside")).toBe("done");
			const again = await a.store[how](id, "set_aside");
			expect(again).toEqual(
				how === "discard"
					? "not_listed"
					: { ok: false, error: { code: "not_listed", status: 409 } },
			);
			await a.sync();
			expect(await a.issues()).toEqual([]);
			expect(await balanceOf(a, w.id.cash)).toBe("1000");
		}
	});

	it("a typed balance that settled the question asks again when its leg goes in any other way", async () => {
		const { w, b } = await doubtful();
		const { undo } = await type(w, b, "933");
		await b.sync();
		// Another phone never saw it typed: for it that is only a leg that goes.
		const c = await w.fresh();
		expect(await asked(c)).toEqual([]);
		ok(await c.do("accounts.undoBalance", { token: undo }));
		await c.sync();
		expect(await asked(c)).toEqual([w.id.cash]);
	});
}
