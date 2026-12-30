/**
 * A leg never counts without its entry, and an entry has exactly the legs of its
 * amount: whatever becomes of the record of either on a disk that fails and a
 * server that is restored.
 */
import { expect, it } from "vitest";
import { recordId } from "../../src/records";
import type { Issue } from "../../src/types";
import { balanceOf, books, spend, titles } from "../ledger";
import { type NewWorld, ok, type Phone, p, type World } from "../world";

const buy = async (w: World, phone: Phone, title: string, amount: string) =>
	ok<{ expense: { id: string } }>(
		await phone.do("expenses.create", spend(w, title, amount)),
	).expense.id;
const syncs = async (...phones: Phone[]) => {
	for (const phone of [...phones, ...phones, ...phones]) await phone.sync();
};
/** The amounts of the legs of an entry, by the rows the phone has. */
const legsOf = async (phone: Phone, id: string) =>
	Object.values(await phone.rows()).flatMap(({ table, row }) =>
		table === "AccountLeg" && [row.expenseId, row.transferId].includes(id)
			? [String(row.amount)]
			: [],
	);
type Choice = Extract<Issue, { kind: "set_aside" }>;
const choices = async (phone: Phone) =>
	(await phone.issues()).filter((i): i is Choice => i.kind === "set_aside");
/** What is listed: of a choice its rows, of a balance the account. */
const listed = async (w: World, phone: Phone) =>
	(await phone.issues()).map((i) => {
		if (i.kind === "set_aside")
			return i.rows.map((r) => `${r.change} ${r.table}`).sort();
		return i.kind === "check_balance" && i.account.id === w.id.cash
			? "cash?"
			: i.kind;
	});
/** Every phone and a new one: these entries, no question, and each balance what its legs say. */
async function agree(w: World, cash: string, names: string[], ...on: Phone[]) {
	await syncs(...on);
	for (const phone of [...on, await w.fresh()]) {
		expect(await phone.issues()).toEqual([]);
		expect(await titles(phone)).toEqual(names);
		expect(await balanceOf(phone, w.id.cash)).toBe(cash);
	}
}

export function entryLegsSuite(newWorld: NewWorld) {
	/**
	 * A taxi of 38 is on both phones, and its record is damaged. A deletes it, and
	 * a restore brings back what there was: the damaged taxi, its leg, and cash at
	 * 1000 less 38. `key`: under a key nobody has, so nothing goes back by itself.
	 */
	async function deletedAndBack(how: { key?: true } = {}) {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const id = await buy(w, a, "Taxi", "38");
		await syncs(a, b);
		const taxi = recordId(p, w.keys, "Expense", id);
		const whole = await w.pulled();
		await w.backend.damage(taxi, how);
		const backup = await w.pulled();
		// Over a record it can read: the damage of a key would be in its way.
		if (how.key) await w.restore(whole);
		await a.sync();
		ok(await a.do("expenses.delete", { params: { id } }));
		await syncs(a);
		expect(await balanceOf(a, w.id.cash)).toBe("1000");
		await w.restore(backup);
		return { w, a, b, id, taxi };
	}

	it("a deletion that goes back over a damaged expense takes the leg along, which is not asked about by itself, and its money (seed 24060517)", async () => {
		const { w, a, b, id } = await deletedAndBack();
		await syncs(a);
		expect(await titles(a)).toEqual(["Lunch"]);
		expect(await legsOf(a, id)).toEqual([]);
		// A had seen the taxi B has when it deleted it, so B has nothing to say of that.
		// By hand: the restored server says 962, and without the taxi it is 1000.
		await agree(w, "1000", ["Lunch"], a, b);
	});

	it("while such a deletion waits for the person the leg waits with it, and goes when they say so", async () => {
		const { w, a, id, taxi } = await deletedAndBack({ key: true });
		await syncs(a);
		// As the server has it: 1000 less the 38 that are there.
		expect(await legsOf(a, id)).toEqual(["-38"]);
		expect(await balanceOf(a, w.id.cash)).toBe("962");
		expect(await listed(w, a)).toEqual(["unreadable"]);
		await a.discard(taxi);
		await syncs(a);
		expect(await legsOf(a, id)).toEqual([]);
		await agree(w, "1000", ["Lunch"], a);
	});

	it("when somebody puts the expense back instead, its lost deletion is asked about as one, and money and leg go or stay with it", async () => {
		for (const isKept of [true, false]) {
			const { w, a, b, id, taxi } = await deletedAndBack({ key: true });
			await syncs(a, b);
			await b.discard(taxi);
			await syncs(b, a);
			expect(await titles(a)).toEqual(["Lunch", "Taxi"]);
			expect(await legsOf(a, id)).toEqual(["-38"]);
			const [choice, ...more] = await choices(a);
			expect(more).toEqual([]);
			expect(choice?.rows.map((r) => r.change)).toContain("removed");
			expect(choice?.rows.map((r) => r.table)).toContain("Expense");
			if (isKept) ok(await a.retry(choice?.id as string));
			else await a.discard(choice?.id as string);
			// By hand: 1000 without it, 962 with it.
			await (isKept
				? agree(w, "1000", ["Lunch"], a, b)
				: agree(w, "962", ["Lunch", "Taxi"], a, b));
			expect(await legsOf(b, id)).toEqual(isKept ? [] : ["-38"]);
		}
	});

	it("a leg whose entry is gone in the vault goes on whichever phone sees it, of a transfer both, and with them their money", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const id = await buy(w, a, "Taxi", "38");
		const { cash, bank } = w.id;
		const money = { from: cash, to: bank, amount: "10" };
		const move = ok<{ id: string }>(await a.do("transfers.create", money));
		await syncs(a, b);
		const gone = (table: string, rowId: string) => ({
			[recordId(p, w.keys, table, rowId)]: { table, id: rowId, deleted: true },
		});
		await w.put({ ...gone("Expense", id), ...gone("Transfer", move.id) });
		// By hand: 1000 less 38 and 10, and 1000 more 10, before.
		expect(await balanceOf(a, cash)).toBe("952");
		// It is out on the screen before it is sent.
		a.faults.writes = async () => {
			throw new Error("offline");
		};
		await a.sync();
		expect(await balanceOf(a, cash)).toBe("1000");
		a.faults.writes = undefined;
		await agree(w, "1000", ["Lunch"], a, b);
		for (const phone of [a, b, await w.fresh()]) {
			expect(await legsOf(phone, id)).toEqual([]);
			expect(await legsOf(phone, move.id)).toEqual([]);
			expect(await balanceOf(phone, bank)).toBe("1000");
		}
	});

	it("where the budget counts some of it, the accounts of such a transfer are asked about, and the balances are right", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const { cash, bank } = w.id;
		const at = recordId(p, w.keys, "AssetAccount", cash);
		const row = { ...(await a.rows())[at]?.row, countedUnits: "300" };
		await w.put({ [at]: { table: "AssetAccount", row } as never });
		await a.sync();
		const input = { from: cash, to: bank, amount: "10", counted: "5" };
		const move = ok<{ id: string }>(await a.do("transfers.create", input));
		await syncs(a);
		const { id } = move;
		await w.put({
			[recordId(p, w.keys, "Transfer", id)]: {
				...{ table: "Transfer", id, deleted: true },
			},
		});
		await syncs(a);
		// By hand 1000 each. Cash counts 295 and the bank 5, which only the transfer
		// said, so each may be off.
		for (const account of [cash, bank])
			expect(await balanceOf(a, account)).toBe("1000");
		const asked = (await a.issues()).flatMap((i) =>
			i.kind === "check_balance" ? [i.account.id] : [],
		);
		expect(asked.sort()).toEqual([cash, bank].sort());
	});

	it("a leg stays while the record of its account can't be read, and holds up no other; then it goes with its money", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const id = await buy(w, a, "Taxi", "38");
		const fare = { ...spend(w, "Bus", "3"), accountId: w.id.bank };
		const { expense: bus } = ok<{ expense: { id: string } }>(
			await a.do("expenses.create", fare),
		);
		await syncs(a, b);
		const gone = (one: string) => ({
			[recordId(p, w.keys, "Expense", one)]: {
				...{ table: "Expense", id: one, deleted: true },
			},
		});
		await w.put({ ...gone(id), ...gone(bus.id) });
		const cash = recordId(p, w.keys, "AssetAccount", w.id.cash);
		await w.backend.damage(cash, { key: true });
		await syncs(a);
		expect(await legsOf(a, id)).toEqual(["-38"]);
		expect(await legsOf(a, bus.id)).toEqual([]);
		expect(await balanceOf(a, w.id.bank)).toBe("1000");
		await a.discard(cash);
		// By hand: 962 went back as it was, and without the taxi it is 1000.
		await agree(w, "1000", ["Lunch"], a, b);
		expect(await legsOf(a, id)).toEqual([]);
	});

	it("a leg stays in a vault that does not add up: its entry may be held back", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const id = await buy(w, a, "Taxi", "38");
		await syncs(a);
		const gone = { table: "Expense", id, deleted: true };
		await w.put({ [recordId(p, w.keys, "Expense", id)]: gone });
		const red = recordId(p, w.keys, "Category", w.id.red);
		a.faults.changes = async (q) => {
			const page = await w.vault.changes(q);
			return { ...page, records: page.records.filter((r) => r.id !== red) };
		};
		await a.wipeCache();
		await syncs(a);
		expect((await a.issues()).map((i) => i.kind)).toContain("withheld");
		expect(await balanceOf(a, w.id.cash)).toBe("962");
		a.faults.changes = undefined;
		for (const { id: issue } of await a.issues()) await a.retry(issue);
		await agree(w, "1000", ["Lunch"], a);
	});

	it("a leg stays while nobody can say what became of its entry, or when that was given up", async () => {
		for (const how of ["damaged", "given up"] as const) {
			const w = await newWorld();
			const [a] = await w.phones(1);
			const id = await buy(w, a, "Taxi", "38");
			await syncs(a);
			const taxi = recordId(p, w.keys, "Expense", id);
			await w.backend.damage(taxi);
			const c = await w.fresh();
			if (how === "given up") await c.discard(taxi);
			await syncs(c);
			expect(await legsOf(c, id), how).toEqual(["-38"]);
			expect(await balanceOf(c, w.id.cash), how).toBe("962");
			// A wakes with its copy, and all is as it was.
			await syncs(a, c);
			await agree(w, "962", ["Lunch", "Taxi"], a, c);
		}
	});

	it("the undo of a deletion brings an expense back with one leg, also when the old one was there without it (seed 24010628)", async () => {
		for (const last of ["keep", "discard"] as const) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const id = await buy(w, b, "Taxi", "19");
			await syncs(b, a);
			const backup = await w.pulled();
			const { undo } = ok<{ undo: string }>(
				await a.do("expenses.delete", { params: { id } }),
			);
			await syncs(a);
			await w.restore(backup);
			await a.sync();
			// A has no copy any more and gives the damaged taxi up. Its leg is whole.
			await w.backend.damage(recordId(p, w.keys, "Expense", id));
			await a.wipeCache();
			await syncs(a);
			await a.discard(recordId(p, w.keys, "Expense", id));
			await syncs(a);
			expect(await legsOf(a, id)).toEqual(["-19"]);
			expect(await balanceOf(a, w.id.cash)).toBe("981");
			ok(await a.do("expenses.undo", { token: undo }));
			// By hand: one taxi of 19, so 1000 less 19, before it is sent and after.
			expect(await balanceOf(a, w.id.cash)).toBe("981");
			await syncs(a);
			expect(await legsOf(a, id)).toEqual(["-19"]);
			expect(await balanceOf(a, w.id.cash)).toBe("981");
			for (const [stored, byLegs] of Object.values(await books(a)))
				expect(stored).toBe(byLegs);
			// The lost deletion is still listed: kept it is 1000, let go of 981.
			const [choice] = await choices(a);
			expect(choice?.rows.map((r) => r.change)).toEqual(["removed", "removed"]);
			if (last === "keep") ok(await a.retry(choice?.id as string));
			else await a.discard(choice?.id as string);
			await syncs(a);
			expect(await balanceOf(a, w.id.cash), last).toBe(
				last === "keep" ? "1000" : "981",
			);
			expect(await legsOf(a, id)).toEqual(last === "keep" ? [] : ["-19"]);
		}
	});
}
