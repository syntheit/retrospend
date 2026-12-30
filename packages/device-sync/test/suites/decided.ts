/**
 * The person's word on a loss. It is said once, on one phone: a Keep brings back
 * what was lost, a Discard writes the row again as it is, and both say that they
 * saw it (mend.ts, `sayDecided`). So no other phone asks, it holds up nothing else,
 * and it moves no money. docs/roadmap/plan-content-binding.md, 6.3 and 6.6.
 */
import { describe, expect, it } from "vitest";
import {
	headId,
	openWire,
	type Payload,
	recordId,
	type WireRecordDto,
} from "../../src/records";
import { balanceOf, spend } from "../ledger";
import { Crash, type NewWorld, ok, type Phone, p, type World } from "../world";

const lunchOf = (w: World) => recordId(p, w.keys, "Expense", w.id.lunch);
const edit = (w: World, title: string, amount: string) => ({
	...{ id: w.id.lunch, title, amount },
	...{ currency: "ARS", date: "2026-12-23" },
});
const syncs = async (phone: Phone, times = 3) => {
	for (let n = 0; n < times; n++) await phone.sync();
};
const lossesOn = async (phone: Phone) =>
	(await phone.issues()).flatMap((issue) =>
		issue.kind === "set_aside"
			? issue.rows.map(({ change, table }) => `${change} ${table}`)
			: [issue.kind],
	);
const choicesOn = async (phone: Phone) =>
	(await phone.issues()).filter(({ kind }) => kind === "set_aside");
const choiceOn = async (phone: Phone) => {
	const [issue] = await choicesOn(phone);
	if (!issue) throw new Error("Nothing is set aside");
	return issue;
};
const amountOn = async (phone: Phone, w: World) =>
	(await phone.read<{ amount: string }>("expenses.get", { id: w.id.lunch }))
		.amount;
/** A record as the vault has it. */
async function stored(w: World, id: string) {
	const wire = (await w.pulled()).find((r) => r.id === id) as WireRecordDto;
	const opened = openWire(p, w.keys, wire);
	if (!("payload" in opened)) throw new Error(`Nobody can read ${id}`);
	const { payload, seen } = opened;
	const said = (payload.times as Payload | undefined)?.said;
	return { version: wire.version, payload, seen, said };
}
/** From here on this phone is not given the record. */
const hide = (w: World, phone: Phone, id: string) => {
	phone.faults.changes = async (query) => {
		const page = await w.vault.changes(query);
		return { ...page, records: page.records.filter((r) => r.id !== id) };
	};
};
/** A and C had 900,000; a restore took it, and B wrote 1 since. */
async function lost(w: World) {
	const [a, b] = await w.phones(2);
	const c = await w.fresh();
	const backup = await w.pulled();
	ok(await a.do("expenses.update", edit(w, "Lunch", "900000")));
	await syncs(a);
	await syncs(c);
	await w.restore(backup);
	await syncs(b);
	ok(await b.do("expenses.update", edit(w, "Lunch", "1")));
	await syncs(b);
	await syncs(a);
	return { a, b, c };
}
/** Records that wait to be written again. */
const waiting = async (phone: Phone) =>
	(await phone.cache().entries("record:")).flatMap(([key, text]) =>
		JSON.parse(text).fix ? [key] : [],
	);
const later = (w: World, title: string) => spend(w, title, "5");

export function decidedSuite(newWorld: NewWorld) {
	describe("the word on a loss", () => {
		for (const state of ["proven", "held back", "its nonce gone"] as const)
			it(`a Discard goes, and holds up no later change: ${state} (F2)`, async () => {
				const w = await newWorld();
				const { a, b, c } = await lost(w);
				const red = recordId(p, w.keys, "Category", w.id.red);
				if (state === "held back") hide(w, a, red);
				if (state === "its nonce gone")
					await w.backend.damage(red, { nonce: true });
				if (state !== "proven") await a.wipeCache();
				await syncs(a);
				const isInDoubt = (await lossesOn(a)).includes("withheld");
				expect(isInDoubt).toBe(state !== "proven");
				await a.discard((await choiceOn(a)).id);
				for (const title of ["one", "two"]) {
					ok(await a.do("expenses.create", later(w, title)));
					await syncs(a);
				}
				expect((await stored(w, lunchOf(w))).said).toBeTruthy();
				const rows = await Promise.all(
					(await w.pulled()).map((wire) => {
						const opened = openWire(p, w.keys, wire);
						return "payload" in opened
							? ((opened.payload.row as Payload)?.title ?? "")
							: "";
					}),
				);
				expect(rows).toEqual(expect.arrayContaining(["one", "two"]));
				// Nobody else asks, whether it had listed it or not.
				for (const phone of [b, c]) {
					await syncs(phone);
					expect(await choicesOn(phone)).toEqual([]);
					expect(await amountOn(phone, w)).toBe("1");
				}
			});

		it("a restore before it was sent changes nothing, and one after takes it from the other phones only (F6)", async () => {
			const w = await newWorld();
			const { a, c } = await lost(w);
			const backup = await w.pulled();
			a.faults.writes = async () => {
				throw new Error("offline");
			};
			await a.discard((await choiceOn(a)).id);
			await syncs(a, 1);
			await w.restore(backup);
			a.faults.writes = undefined;
			await syncs(a);
			expect((await stored(w, lunchOf(w))).said).toBeTruthy();
			await w.restore(backup);
			await syncs(a);
			expect(await a.issues()).toEqual([]);
			await syncs(c);
			expect(await lossesOn(c)).toEqual(["edited Expense"]);
			await c.discard((await choiceOn(c)).id);
			await syncs(c);
			await syncs(a);
			expect([await a.issues(), await c.issues()]).toEqual([[], []]);
		});

		for (const [mine, theirs] of [
			["keep", "discard"],
			["discard", "keep"],
			["discard", "discard"],
		] as const)
			it(`${mine} on one phone and ${theirs} on the other at the same time: nobody is asked again`, async () => {
				const w = await newWorld();
				const { a, b, c } = await lost(w);
				await syncs(c);
				for (const [phone, word] of [
					[a, mine],
					[c, theirs],
				] as const) {
					const { id } = await choiceOn(phone);
					if (word === "keep") ok(await phone.retry(id));
					else await phone.discard(id);
				}
				for (let n = 0; n < 3; n++)
					for (const phone of [a, c, b]) await phone.sync();
				const isKept = mine === "keep" || theirs === ("keep" as string);
				for (const phone of [a, b, c]) {
					expect(await phone.issues()).toEqual([]);
					expect(await amountOn(phone, w)).toBe(isKept ? "900000" : "1");
				}
			});

		it("a hundred at once: every row is as it was but for the word, and no money moves", async () => {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			w.backend.pageSize = 500;
			const ids: string[] = [];
			for (let n = 0; n < 100; n++) {
				const { expense } = ok<{ expense: { id: string } }>(
					await a.do("expenses.create", {
						...later(w, `T${n}`),
					}),
				);
				ids.push(expense.id);
			}
			await syncs(a);
			await syncs(b);
			const backup = await w.pulled();
			for (const [n, id] of ids.entries())
				ok(await a.do("expenses.update", { ...later(w, `U${n}`), id }));
			await syncs(a);
			await w.restore(backup);
			await syncs(b);
			for (const [n, id] of ids.entries())
				ok(await b.do("expenses.update", { ...later(w, `V${n}`), id }));
			await syncs(b);
			await syncs(a);
			const contents = async () =>
				Object.fromEntries(
					(await w.pulled()).flatMap((wire) => {
						const opened = openWire(p, w.keys, wire);
						if (!("payload" in opened) || !opened.payload.table) return [];
						const { times, ...payload } = opened.payload;
						const { said: _said, ...rest } = (times ?? {}) as Payload;
						return [[wire.id, { ...payload, times: rest }]];
					}),
				);
			const before = await contents();
			const cash = await balanceOf(a, w.id.cash);
			const all = await choicesOn(a);
			expect(all.length).toBeGreaterThan(50);
			for (const { id } of all) await a.discard(id);
			await syncs(a);
			expect(await contents()).toEqual(before);
			for (const phone of [a, b]) {
				await syncs(phone);
				expect(await phone.issues()).toEqual([]);
				expect(await balanceOf(phone, w.id.cash)).toBe(cash);
			}
		});

		it("a new row that was lost whole is asked about on each phone that had it: there is nothing to say it in", async () => {
			const w = await newWorld();
			const [a] = await w.phones(1);
			const c = await w.fresh();
			const backup = await w.pulled();
			ok(await a.do("expenses.create", later(w, "Taxi")));
			await syncs(a);
			await syncs(c);
			await w.restore(backup);
			await syncs(a);
			const rows = async () =>
				(await w.pulled()).filter(({ id }) => id !== headId(p, w.keys));
			const before = await rows();
			await a.discard((await choiceOn(a)).id);
			await syncs(a);
			expect(await rows()).toEqual(before);
			await syncs(c);
			expect(await lossesOn(c)).toContain("added Expense");
		});

		for (const isSeen of [false, true])
			it(`two phones keep a new row that was lost whole, of which one had an older version: ${isSeen ? "what was changed since by somebody who saw both stays" : "the newer one is there in the end, and nobody asks (liar 26000986)"}`, async () => {
				const w = await newWorld();
				const [a, b] = await w.phones(2);
				const backup = await w.pulled();
				const { expense } = ok<{ expense: { id: string } }>(
					await a.do("expenses.create", later(w, "Taxi")),
				);
				await syncs(a);
				await syncs(b);
				const paid = (amount: string) => ({
					...{ ...later(w, "Taxi"), id: expense.id, amount },
				});
				ok(await a.do("expenses.update", paid("900000")));
				await syncs(a);
				if (isSeen) await syncs(b);
				await w.restore(backup);
				await syncs(b);
				await syncs(a);
				ok(await a.retry((await choiceOn(a)).id));
				// B is first, and A says it over the rows of before.
				ok(await b.retry((await choiceOn(b)).id));
				await syncs(b);
				if (isSeen) {
					ok(await b.do("expenses.update", paid("950000")));
					await syncs(b);
				}
				await syncs(a);
				await syncs(b);
				const id = recordId(p, w.keys, "Expense", expense.id);
				const now = (await (await w.fresh()).rows())[id]?.row.amount;
				expect(now).toBe(isSeen ? "950000" : "900000");
				for (const phone of [a, b]) expect(await choicesOn(phone)).toEqual([]);
			});
		it("not over a copy whose gap is open: whoever has the newer one still puts it there", async () => {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const c = await w.fresh();
			const backup = await w.pulled();
			ok(await a.do("expenses.update", edit(w, "Lunch", "900000")));
			await syncs(a);
			await w.restore(backup);
			await syncs(b);
			ok(await c.do("expenses.update", edit(w, "Lunch", "7")));
			await syncs(c);
			await w.backend.damage(lunchOf(w));
			// B puts the first one back over the 7, which only C has.
			await syncs(b);
			await syncs(a);
			const { version } = await stored(w, lunchOf(w));
			await a.discard((await choiceOn(a)).id);
			await syncs(a);
			expect(await stored(w, lunchOf(w))).toMatchObject({
				...{ version, said: undefined },
			});
			await syncs(c);
			for (const phone of [a, b, c]) {
				await syncs(phone);
				expect(await amountOn(phone, w)).toBe("7");
			}
		});

		it("a copy that is on its way back over a damaged one says it with that", async () => {
			const w = await newWorld();
			const { a, c } = await lost(w);
			await w.backend.damage(lunchOf(w));
			a.faults.writes = async () => {
				throw new Error("offline");
			};
			await syncs(a);
			await a.discard((await choiceOn(a)).id);
			// A conflict that nothing explains: it reads the whole vault again first.
			a.faults.writes = async () => {
				throw Object.assign(new Error("no"), { status: 409, code: "conflict" });
			};
			await syncs(a, 1);
			a.faults.writes = undefined;
			await syncs(a);
			const now = await stored(w, lunchOf(w));
			expect(now.payload.mended).toBeDefined();
			expect(now.said).toBeTruthy();
			await syncs(c);
			expect(await c.issues()).toEqual([]);
			expect(await amountOn(c, w)).toBe("1");
		});

		it("nor over a record nobody can read, in a vault in doubt: that waits for a word of its own", async () => {
			const w = await newWorld();
			const { a } = await lost(w);
			hide(w, a, recordId(p, w.keys, "Category", w.id.red));
			await a.wipeCache();
			await syncs(a);
			const { id } = await choiceOn(a);
			await w.backend.damage(lunchOf(w));
			await syncs(a);
			expect(await lossesOn(a)).toContain("altered");
			await a.discard(id);
			expect(await waiting(a)).toEqual([]);
			await syncs(a);
			expect(await lossesOn(a)).toContain("altered");
		});

		it("nor over the very copy that was lost, when the app died before it took the server's in", async () => {
			const w = await newWorld();
			const [a] = await w.phones(1);
			const backup = await w.pulled();
			ok(await a.do("expenses.update", edit(w, "Lunch", "900000")));
			await syncs(a);
			await w.restore(backup);
			a.faults.nap = async () => {
				if ((await a.actions.entries("aside:")).length === 0) return;
				a.faults.nap = undefined;
				a.faults.crashIn = 0;
			};
			await expect(a.sync()).rejects.toThrow(Crash);
			await a.restart();
			expect(await amountOn(a, w)).toBe("900000");
			await a.discard((await choiceOn(a)).id);
			expect(await waiting(a)).toEqual([]);
			// It finds the same loss once it takes the server's in, and asks again.
			await syncs(a);
			expect((await stored(w, lunchOf(w))).version).toBe(1);
			await a.discard((await choiceOn(a)).id);
			await syncs(a);
			expect(await a.issues()).toEqual([]);
			expect(await amountOn(a, w)).toBe("12.5");
			expect((await stored(w, lunchOf(w))).version).toBe(2);
		});

		it("nor over a record that was given up", async () => {
			const w = await newWorld();
			const [a] = await w.phones(1);
			const backup = await w.pulled();
			ok(await a.do("expenses.update", edit(w, "Lunch", "900000")));
			await syncs(a);
			await w.restore(backup);
			await w.backend.damage(lunchOf(w));
			const b = await w.fresh();
			await b.discard(lunchOf(w));
			await syncs(b);
			await syncs(a);
			const { version } = await stored(w, lunchOf(w));
			const choice = await choiceOn(a);
			await a.discard(choice.id);
			await syncs(a);
			expect((await stored(w, lunchOf(w))).version).toBe(version);
		});

		it("one that is kept and taken back before it was sent is said by no other change of the row", async () => {
			const w = await newWorld();
			const { a, c } = await lost(w);
			const { id } = await choiceOn(a);
			const { undo } = ok<{ undo: string }>(await a.retry(id));
			const back = w.action("x", { token: undo });
			ok(await a.store.write({ ...back, route: ["sync", "undo"] }));
			ok(await a.do("expenses.update", edit(w, "Lunch 2", "1")));
			await syncs(a);
			expect((await stored(w, lunchOf(w))).payload.row).toMatchObject({
				...{ title: "Lunch 2", amount: "1" },
			});
			await syncs(c);
			expect(await lossesOn(c)).toEqual(["edited Expense"]);
		});

		it("nor does that take out what another phone said of it meanwhile", async () => {
			const w = await newWorld();
			const { a, b, c } = await lost(w);
			const slept = b;
			await syncs(c);
			const { undo } = ok<{ undo: string }>(
				await a.retry((await choiceOn(a)).id),
			);
			const back = w.action("x", { token: undo });
			ok(await a.store.write({ ...back, route: ["sync", "undo"] }));
			await c.discard((await choiceOn(c)).id);
			await syncs(c);
			const said = (await stored(w, lunchOf(w))).seen;
			ok(await a.do("expenses.update", edit(w, "Lunch 2", "1")));
			await syncs(a);
			const { seen } = await stored(w, lunchOf(w));
			expect(seen).toEqual(expect.arrayContaining([...said]));
			await syncs(slept);
			expect(await slept.issues()).toEqual([]);
		});

		it("a kept loss that is taken back is not asked about on a phone that only had what both were made from", async () => {
			const w = await newWorld();
			const { a } = await lost(w);
			const slept = await w.fresh();
			const { undo } = ok<{ undo: string }>(
				await a.retry((await choiceOn(a)).id),
			);
			await syncs(a);
			const back = w.action("x", { token: undo });
			ok(await a.store.write({ ...back, route: ["sync", "undo"] }));
			await syncs(a);
			const { seen } = await stored(w, lunchOf(w));
			expect(seen.filter((pair) => pair.startsWith("1:"))).toHaveLength(1);
			await syncs(slept);
			expect(await slept.issues()).toEqual([]);
		});
	});
}
