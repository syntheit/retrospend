/**
 * A leg never counts without its entry, and an entry has exactly the legs of its
 * amount: whatever becomes of the record of either on a disk that fails and a
 * server that is restored. A phone that takes a leg out or brings one back by
 * itself asks about the account in the same upload.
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
/** Every phone and a new one: these entries and this much in cash, which the person is asked about. They say that it is right, and that settles it. */
async function agree(w: World, cash: string, names: string[], ...on: Phone[]) {
	await syncs(...on);
	for (const isAsked of [true, false]) {
		for (const phone of [...on, await w.fresh()]) {
			expect(await listed(w, phone)).toEqual(isAsked ? ["cash?"] : []);
			expect(await titles(phone)).toEqual(names);
			expect(await balanceOf(phone, w.id.cash)).toBe(cash);
		}
		const [question] = await (on[0] as Phone).issues();
		if (question?.kind !== "check_balance") continue;
		const { id, kind, seen } = question;
		await on[0]?.store.discard(id, kind, seen);
		await syncs(...on);
	}
}
const type = async (w: World, phone: Phone, balance: string) =>
	ok(await phone.do("accounts.updateBalance", { id: w.id.cash, balance }));
/** The vault as it would be, had only the deletion of these expenses come back. */
const goneIn = (w: World, ...ids: string[]) =>
	Object.fromEntries(
		ids.map((id) => [
			recordId(p, w.keys, "Expense", id),
			{ table: "Expense", id, deleted: true },
		]),
	);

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
		await a.sync();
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
			await syncs(a, b);
			for (const phone of [a, b, await w.fresh()]) {
				expect(await phone.issues()).toEqual([]);
				expect(await titles(phone)).toEqual(
					isKept ? ["Lunch"] : ["Lunch", "Taxi"],
				);
				expect(await balanceOf(phone, w.id.cash)).toBe(isKept ? "1000" : "962");
			}
			expect(await legsOf(b, id)).toEqual(isKept ? [] : ["-38"]);
		}
	});

	it("the legs of a transfer that is gone go both, with their money, and both accounts are asked about", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const { cash, bank } = w.id;
		const money = { from: cash, to: bank, amount: "10" };
		const { id } = ok<{ id: string }>(await a.do("transfers.create", money));
		await syncs(a, b);
		const record = recordId(p, w.keys, "Transfer", id);
		await w.put({ [record]: { table: "Transfer", id, deleted: true } });
		// Out on the screen before it is sent. By hand it is 1000 in each again.
		a.faults.writes = async () => {
			throw new Error("offline");
		};
		await a.sync();
		expect(await balanceOf(a, cash)).toBe("1000");
		a.faults.writes = undefined;
		await syncs(a, b);
		for (const phone of [a, b, await w.fresh()]) {
			expect(await legsOf(phone, id)).toEqual([]);
			for (const account of [cash, bank])
				expect(await balanceOf(phone, account)).toBe("1000");
			const asked = (await phone.issues()).flatMap((i) =>
				i.kind === "check_balance" ? [i.account.id] : [],
			);
			expect(asked.sort()).toEqual([cash, bank].sort());
		}
	});

	it("a balance somebody typed while such a leg waited stays, and is asked about", async () => {
		// By hand: 962 with the 38 of a taxi nobody sees. The person says 1000, and
		// that is what cash holds, whatever becomes of the leg.
		const w = await newWorld();
		const [a] = await w.phones(1);
		const id = await buy(w, a, "Taxi", "38");
		await syncs(a);
		await w.put(goneIn(w, id));
		const red = recordId(p, w.keys, "Category", w.id.red);
		a.faults.changes = async (q) => {
			const page = await w.vault.changes(q);
			return { ...page, records: page.records.filter((r) => r.id !== red) };
		};
		await a.wipeCache();
		await syncs(a);
		expect(await balanceOf(a, w.id.cash)).toBe("962");
		await type(w, a, "1000");
		await syncs(a);
		a.faults.changes = undefined;
		for (const { id: issue } of await a.issues()) await a.retry(issue);
		await agree(w, "1000", ["Lunch"], a);
		expect(await legsOf(a, id)).toEqual([]);
	});

	it("a balance they said is right stays under a leg that goes, too", async () => {
		// By hand: cash holds 962 with the taxi, and the person says so.
		const w = await newWorld();
		const [a] = await w.phones(1);
		const id = await buy(w, a, "Taxi", "38");
		await syncs(a);
		const cash = recordId(p, w.keys, "AssetAccount", w.id.cash);
		const account = (await a.rows())[cash] as object;
		await w.put({ [cash]: { ...account, check: true } as never });
		await syncs(a);
		w.tick();
		await a.discard(cash);
		await syncs(a);
		expect(await a.issues()).toEqual([]);
		await w.put(goneIn(w, id));
		await agree(w, "962", ["Lunch"], a);
		expect(await legsOf(a, id)).toEqual([]);
	});

	it("the deletion of a leg that goes back over its copy asks as well, though the entry is still there", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const id = await buy(w, b, "Taxi", "38");
		await syncs(b, a);
		const [leg = ""] =
			Object.entries(await b.rows()).find(
				([, { table }]) => table === "AccountLeg",
			) ?? [];
		ok(await a.do("expenses.delete", { params: { id } }));
		await syncs(a);
		await w.backend.damage(recordId(p, w.keys, "Expense", id));
		await w.backend.damage(leg);
		await syncs(b);
		const question = (await b.issues()).find((i) => i.kind === "check_balance");
		await b.discard(question?.id as string);
		const cab = { ...spend(w, "Cab", "38"), id };
		ok(await b.do("expenses.update", cab));
		await syncs(b);
		expect(await b.issues()).toEqual([]);
		// A knows of the leg's deletion, and B's change of the entry stands.
		await syncs(a);
		expect(await titles(a)).toEqual(["Cab", "Lunch"]);
		expect(await legsOf(a, id)).toEqual([]);
		expect(await listed(w, a)).toContain("cash?");
		await b.sync();
		expect(await listed(w, b)).toEqual(["cash?"]);
	});

	it("an entry the person puts back takes the question along also in a vault that nothing proves", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const id = await buy(w, b, "Taxi", "38");
		await syncs(b, a);
		ok(await a.do("expenses.delete", { params: { id } }));
		await syncs(a);
		const taxi = recordId(p, w.keys, "Expense", id);
		await w.backend.damage(taxi, { nonce: true });
		await syncs(b);
		expect(await listed(w, b)).toContain("altered");
		await b.discard(taxi);
		let uploads = 0;
		b.faults.writes = async (batch) => {
			if (uploads++ > 0) throw new Error("offline");
			return w.vault.writes(batch);
		};
		await b.sync();
		const c = await w.fresh();
		expect(await titles(c)).toEqual(["Lunch", "Taxi"]);
		expect(await listed(w, c)).toContain("cash?");
	});

	it.each(["It's right", "nothing"])(
		"nor does it move when a copy of the leg went back without its money, and the person said %s",
		async (word) => {
			// By hand: the deletion had put the 38 back, so cash held 1000 when the taxi
			// and its leg went back as copies, and holds that without them.
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const id = await buy(w, b, "Taxi", "38");
			await syncs(b, a);
			const [leg = ""] =
				Object.entries(await b.rows()).find(
					([, { table }]) => table === "AccountLeg",
				) ?? [];
			ok(await a.do("expenses.delete", { params: { id } }));
			await syncs(a);
			await w.backend.damage(recordId(p, w.keys, "Expense", id));
			await w.backend.damage(leg);
			await syncs(b);
			expect(await titles(b)).toEqual(["Lunch", "Taxi"]);
			expect(await balanceOf(b, w.id.cash)).toBe("1000");
			const question = (await b.issues()).find(
				(i) => i.kind === "check_balance",
			);
			expect(question).toBeDefined();
			if (word !== "nothing") await b.discard(question?.id as string);
			await b.sync();
			// The deletion of the taxi alone comes back.
			await w.put(goneIn(w, id));
			await agree(w, "1000", ["Lunch"], b, a);
			expect(await legsOf(b, id)).toEqual([]);
		},
	);

	/** B puts a taxi back that A had deleted, as that deletion was damaged, and the connection drops after the first upload. */
	async function cutAfterEntry() {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const id = await buy(w, b, "Taxi", "38");
		await syncs(b, a);
		ok(await a.do("expenses.delete", { params: { id } }));
		await syncs(a);
		await w.backend.damage(recordId(p, w.keys, "Expense", id));
		let uploads = 0;
		b.faults.writes = async (batch) => {
			if (uploads++ > 0) throw new Error("offline");
			return w.vault.writes(batch);
		};
		await b.sync();
		b.faults.writes = undefined;
		return { w, b, id };
	}

	it("an entry that goes back brings the question before its leg follows, on every phone", async () => {
		const { w, b, id } = await cutAfterEntry();
		const c = await w.fresh();
		expect(await titles(c)).toEqual(["Lunch", "Taxi"]);
		expect(await legsOf(c, id)).toEqual([]);
		expect(await listed(w, c)).toEqual(["cash?"]);
		// By hand: 1000 less 38, once the leg is there.
		await agree(w, "962", ["Lunch", "Taxi"], b, c);
		expect(await legsOf(c, id)).toEqual(["-38"]);
	});

	it("its leg follows also when somebody changed the entry since, and not when they answered", async () => {
		for (const isAnswered of [false, true]) {
			const { w, b, id } = await cutAfterEntry();
			const c = await w.fresh();
			const edit = { ...spend(w, "Cab", "38"), id };
			ok(await c.do("expenses.update", edit));
			if (isAnswered) await type(w, c, "970");
			await syncs(c, b);
			// By hand 962, or the 970 the person typed, which no leg moves any more.
			if (!isAnswered) await agree(w, "962", ["Cab", "Lunch"], b, c);
			await syncs(b, c);
			for (const phone of [b, c]) {
				expect(await phone.issues()).toEqual([]);
				expect(await balanceOf(phone, w.id.cash)).toBe(
					isAnswered ? "970" : "962",
				);
				expect(await legsOf(phone, id)).toEqual(isAnswered ? [] : ["-38"]);
			}
		}
	});

	it("an account that can't be read when the entry goes back takes the question along, and holds what its copy says", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const id = await buy(w, b, "Taxi", "38");
		await syncs(b, a);
		const taxi = recordId(p, w.keys, "Expense", id);
		ok(await a.do("expenses.delete", { params: { id } }));
		await syncs(a);
		await w.backend.damage(taxi);
		const cash = recordId(p, w.keys, "AssetAccount", w.id.cash);
		await w.backend.damage(cash, { key: true });
		await syncs(b);
		expect(await listed(w, b)).toContain("unreadable");
		await b.discard(cash);
		// By hand: B's copy of cash is from before the deletion, 962 with the taxi.
		await agree(w, "962", ["Lunch", "Taxi"], b);
		expect(await legsOf(b, id)).toEqual(["-38"]);
	});

	it("so it does when that copy is the newest there was", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const id = await buy(w, b, "Taxi", "38");
		await syncs(b, a);
		ok(await a.do("expenses.delete", { params: { id } }));
		await syncs(a);
		// B takes in all of the deletion but the taxi's own, which waits for the person.
		const taxi = recordId(p, w.keys, "Expense", id);
		await w.backend.damage(taxi, { key: true });
		await syncs(b);
		const cash = recordId(p, w.keys, "AssetAccount", w.id.cash);
		await w.backend.damage(cash, { key: true });
		await syncs(b);
		await b.discard(taxi);
		await b.sync();
		await b.discard(cash);
		// It says 1000, of after the deletion, and nobody but the person vouches for that.
		await agree(w, "1000", ["Lunch", "Taxi"], b);
		expect(await legsOf(b, id)).toEqual(["-38"]);
	});

	it("a server that holds the account back answers nothing: the leg waits for a vault that is proven", async () => {
		const { w, b, id } = await cutAfterEntry();
		const cash = recordId(p, w.keys, "AssetAccount", w.id.cash);
		const c = await w.fresh();
		await buy(w, c, "Bus", "5");
		await syncs(c);
		b.faults.changes = async (q) => {
			const page = await w.vault.changes(q);
			return { ...page, records: page.records.filter((r) => r.id !== cash) };
		};
		await syncs(b);
		expect(await listed(w, b)).toEqual(
			expect.arrayContaining(["withheld", "cash?"]),
		);
		expect(await legsOf(b, id)).toEqual([]);
		b.faults.changes = undefined;
		for (const { id: issue } of await b.issues()) await b.retry(issue);
		// By hand: 1000 less 5 and less 38.
		await agree(w, "957", ["Bus", "Lunch", "Taxi"], b);
		expect(await legsOf(b, id)).toEqual(["-38"]);
	});

	it("the question stays where nobody has the leg any more", async () => {
		const { w, b, id } = await cutAfterEntry();
		await b.wipeCache();
		await syncs(b);
		expect(await legsOf(b, id)).toEqual([]);
		await agree(w, "1000", ["Lunch", "Taxi"], b);
	});

	it("an entry the person gives up asks about the account that still counts it", async () => {
		// A deleted the taxi. A restore takes that, the taxi is damaged by then, and
		// the cache is cleared: nobody knows of the deletion any more.
		const { w, a, id, taxi } = await deletedAndBack({ key: true });
		await a.sync();
		await a.wipeCache();
		await syncs(a);
		await a.discard(taxi);
		await a.sync();
		// By hand: 1000 less the 38 of a taxi that is on no screen.
		for (const phone of [a, await w.fresh()]) {
			expect(await titles(phone)).toEqual(["Lunch"]);
			expect(await balanceOf(phone, w.id.cash)).toBe("962");
			expect(await legsOf(phone, id)).toEqual(["-38"]);
			expect(await listed(w, phone)).toContain("cash?");
		}
		await type(w, a, "1000");
		await syncs(a);
		expect(await balanceOf(await w.fresh(), w.id.cash)).toBe("1000");
	});

	it("a leg that can't go leaves the question: what it moves can't be written", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const id = await buy(w, a, "Taxi", "38");
		await syncs(a);
		// The balance of the day counts the leg, which somebody wrote anew since.
		await type(w, a, "962");
		await syncs(a);
		const find = async (table: string) =>
			Object.entries(await a.rows()).find(([, one]) => one.table === table);
		const [day = "", balance] = (await find("AssetSnapshot")) ?? [];
		const [leg = "", was] = (await find("AccountLeg")) ?? [];
		const row = { ...was?.row, date: balance?.row.date };
		const anew = { table: "AccountLeg", row, times: { row: w.tick() } };
		await w.put({ [leg]: anew as never, ...goneIn(w, id) });
		await w.backend.damage(day, { key: true });
		await syncs(a);
		expect(await legsOf(a, id)).toEqual(["-38"]);
		expect(await balanceOf(a, w.id.cash)).toBe("962");
		expect((await listed(w, a)).sort()).toEqual(["cash?", "unreadable"]);
		// The recorded balance goes back, and the leg goes with its 38.
		await a.discard(day);
		await agree(w, "1000", ["Lunch"], a);
		expect(await legsOf(a, id)).toEqual([]);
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
		await w.put(goneIn(w, id, bus.id));
		const cash = recordId(p, w.keys, "AssetAccount", w.id.cash);
		await w.backend.damage(cash, { key: true });
		await syncs(a);
		expect(await legsOf(a, id)).toEqual(["-38"]);
		expect(await legsOf(a, bus.id)).toEqual([]);
		expect(await balanceOf(a, w.id.bank)).toBe("1000");
		// Nobody has to be asked about the bank any more for the rest of this.
		const inBank = (await a.issues()).find((i) => i.kind === "check_balance");
		await a.discard(inBank?.id as string);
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
		await w.put(goneIn(w, id));
		const red = recordId(p, w.keys, "Category", w.id.red);
		a.faults.changes = async (q) => {
			const page = await w.vault.changes(q);
			return { ...page, records: page.records.filter((r) => r.id !== red) };
		};
		await a.wipeCache();
		await syncs(a);
		expect((await a.issues()).map((i) => i.kind)).toContain("withheld");
		expect(await balanceOf(a, w.id.cash)).toBe("962");
		// Nor does it go along with a change of the person, which leaves all the same.
		const day = { currency: "ARS", date: "2026-12-24" };
		ok(await a.do("expenses.create", { ...day, title: "Tea", amount: "2" }));
		await syncs(a);
		expect(await titles(await w.fresh())).toEqual(["Lunch", "Tea"]);
		expect(await legsOf(a, id)).toEqual(["-38"]);
		a.faults.changes = undefined;
		for (const { id: issue } of await a.issues()) await a.retry(issue);
		await agree(w, "1000", ["Lunch", "Tea"], a);
	});

	it("a leg stays while nobody can say what became of its entry, and when somebody gives that up", async () => {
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
			for (const phone of [a, c, await w.fresh()]) {
				// Given up, it was on no screen for a while, and that was asked about.
				expect(await listed(w, phone)).toEqual(
					how === "given up" ? ["cash?"] : [],
				);
				expect(await titles(phone)).toEqual(["Lunch", "Taxi"]);
				expect(await balanceOf(phone, w.id.cash)).toBe("962");
			}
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
