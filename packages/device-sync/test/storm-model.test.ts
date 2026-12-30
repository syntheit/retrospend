/** What the random rounds take for a loss, on days written out by hand. */
import { describe, expect, it } from "vitest";
import { openWire, recordId, type WireRecordDto } from "../src/records";
import type { SetAsideRow } from "../src/types";
import { wholeRow } from "./fake-db";
import { spend } from "./ledger";
import { memoryBackend } from "./memory-vault";
import { act, backUp, look, openRound } from "./suites/storm";
import {
	createLineage,
	createUnits,
	createWatch,
	type Lineage,
	legDeletion,
	legsAstray,
} from "./suites/storm-model";
import { createSeen } from "./suites/storm-seen";
import {
	readBy,
	reasonAgainst,
	reasonAgainstKeep,
	wrongUndo,
} from "./suites/storm-undo";
import {
	Crash,
	newWorld,
	ok,
	type Phone,
	p,
	type SealedRow,
	type World,
} from "./world";

const choiceOn = async (phone: Phone) => {
	const [issue] = await phone.issues();
	if (issue?.kind !== "set_aside") throw new Error("Nothing is set aside");
	return issue;
};

/** Tells the lineage of every upload, as a random round does. */
function follow(w: World, lineage: Lineage) {
	const { writes } = w.vault;
	w.vault.writes = async (batch) => {
		const answer = await writes(batch);
		for (const { id, baseVersion, ciphertext } of batch.writes) {
			const wire = { id, version: baseVersion + 1, ciphertext };
			const opened = openWire(p, w.keys, wire as WireRecordDto);
			if ("payload" in opened) lineage.wrote(id, opened.payload, wire.version);
		}
		return answer;
	};
}

/** The app dies in a sync that has set rows aside, and taken nothing in. */
async function diesOnceAsideIsSet(a: Phone) {
	a.faults.nap = async () => {
		if ((await a.actions.entries("aside:")).length === 0) return;
		a.faults.nap = undefined;
		a.faults.crashIn = 0;
	};
	await expect(a.sync()).rejects.toThrow(Crash);
	await a.restart();
}

/** A transfer a restore took, set aside by a sync that then died, so the phone still has it. */
async function halfwayThere() {
	const w = await newWorld(await memoryBackend());
	const [a] = await w.phones(1);
	const backup = await w.pulled();
	const money = { from: w.id.cash, to: w.id.bank, amount: "6" };
	const { id } = ok<{ id: string }>(await a.do("transfers.create", money));
	await a.sync();
	await a.restart();
	const watch = createWatch(w, createLineage());
	expect(await watch.look(a)).toBeNull();
	await w.restore(backup);
	await diesOnceAsideIsSet(a);
	const isHere = async () =>
		Object.values(await a.rows()).some(({ row }) => row.id === id);
	expect(await isHere()).toBe(true);
	return { w, a, watch, isHere };
}

it("a row the person kept, took back and then discarded while the phone still had it is no loss (seed 50957)", async () => {
	const { w, a, watch, isHere } = await halfwayThere();
	const first = await choiceOn(a);
	const kept = ok<{ undo: string }>(await a.retry(first.id));
	watch.decide(a, first.rows, true);
	const undo = w.action("x", { token: kept.undo });
	ok(await a.store.write({ ...undo, route: ["sync", "undo"] }));
	watch.owesAgain(a, first.rows);
	const second = await choiceOn(a);
	expect(second.id).not.toBe(first.id);
	await a.discard(second.id);
	watch.decide(a, second.rows, false);
	expect(await isHere()).toBe(true);
	expect(await a.sync()).toMatchObject({ status: "ok", issues: 0 });
	expect(await isHere()).toBe(false);
	expect(await watch.look(a)).toBeNull();
});

it("a row that goes while nobody discarded it, or after a whole sync still had it, is a loss", async () => {
	for (const isDiscarded of [false, true]) {
		const { a, watch } = await halfwayThere();
		if (isDiscarded) {
			watch.decide(a, (await choiceOn(a)).rows, false);
			watch.tookIn(a);
		}
		await a.sync();
		expect(await watch.look(a)).toBeNull();
		// The list loses it, as a fault of the phone would.
		for (const [key] of await a.actions.entries("aside:"))
			await a.actions.delete(key);
		await a.restart();
		expect(await watch.look(a)).toContain("lost without a word");
	}
});

it("a row the phone lists as its own later upload has it is no loss, one listed as it never was is (seed 10100242)", async () => {
	for (const isKnown of [true, false]) {
		const w = await newWorld(await memoryBackend());
		const [a] = await w.phones(1);
		const lunch = recordId(p, w.keys, "Expense", w.id.lunch);
		const lineage = createLineage();
		if (isKnown) follow(w, lineage);
		const edit = async (title: string) =>
			ok(
				await a.do("expenses.update", {
					id: w.id.lunch,
					title,
					amount: "12.5",
					currency: "ARS",
					date: "2026-12-23",
				}),
			);
		await edit("Dinner");
		await a.sync();
		const watch = createWatch(w, lineage);
		expect(await watch.look(a)).toBeNull();
		// The next one is stored, and the phone does not hear of it.
		await edit("Supper");
		a.faults.writes = async (batch) => {
			await w.vault.writes(batch);
			a.faults.changes = async () => {
				throw new Error("offline");
			};
			throw new Error("the answer is lost");
		};
		await a.sync();
		await w.restore(await w.pulled());
		await w.backend.damage(lunch);
		const other = await w.fresh();
		await other.discard(lunch);
		await other.sync();
		a.faults.writes = undefined;
		a.faults.changes = undefined;
		await a.sync();
		expect((await choiceOn(a)).rows).toMatchObject([
			{ record: lunch, change: "added", mine: { title: "Supper" } },
		]);
		const said = await watch.look(a);
		if (isKnown) expect(said).toBeNull();
		else expect(said).toContain("lost without a word");
	}
});

it("a row that was sent again with an edit after a restore, and then deleted, is no loss for a phone that had it as first sent (seed 10102120)", async () => {
	for (const isKnown of [true, false]) {
		const w = await newWorld(await memoryBackend());
		const [a, b] = await w.phones(2);
		const lineage = createLineage();
		if (isKnown) follow(w, lineage);
		const backup = { wires: await w.pulled(), server: lineage.backup() };
		const taxi = { amount: "27", currency: "ARS", date: "2026-12-24" };
		const made = await a.do("expenses.create", {
			...taxi,
			title: "Taxi",
			accountId: w.id.cash,
		});
		const { id } = ok<{ expense: { id: string } }>(made).expense;
		// Stored, and the phone does not hear of it.
		a.faults.writes = async (batch) => {
			await w.vault.writes(batch);
			a.faults.changes = async () => {
				throw new Error("offline");
			};
			throw new Error("the answer is lost");
		};
		await a.sync();
		await b.sync();
		const watch = createWatch(w, lineage);
		expect(await watch.look(b)).toBeNull();
		await w.restore(backup.wires);
		lineage.restored(backup.server);
		a.faults.writes = undefined;
		a.faults.changes = undefined;
		// Its clock went back, so no time says that this came later.
		w.wait(-48 * 3_600_000);
		ok(await a.do("expenses.update", { ...taxi, id, title: "Cab" }));
		await a.sync();
		ok(await a.do("expenses.delete", { params: { id } }));
		await a.sync();
		await b.sync();
		expect(Object.values(await b.rows()).some((r) => r.row.id === id)).toBe(
			false,
		);
		// The deletion says that its writer saw another version there, so this phone
		// asks all the same. The model is asked about the list being gone.
		expect((await choiceOn(b)).rows.map((r) => r.change)).toContain("added");
		await loseList(b);
		const said = await watch.look(b);
		if (isKnown) expect(said).toBeNull();
		else expect(said).toContain("lost without a word");
	}
});

describe("a leg and its entry (seeds 24010628 and 24060517)", () => {
	const row = (table: string, id: string, more: object = {}) => ({
		table,
		row: { id, ...more },
	});
	const taxi = row("Expense", "taxi");
	const fare = (id: string) =>
		row("AccountLeg", id, { expenseId: "taxi", accountId: "a", amount: "-19" });
	const side = (id: string, accountId: string) =>
		row("AccountLeg", id, { transferId: "move", accountId, amount: "5" });
	const typed = row("AccountLeg", "typed", { accountId: "a", amount: "1" });

	it("each leg is where its entry is, once; a transfer has one in each account, and a typed balance names none", () => {
		const said = (rows: object[], isLost = false) =>
			legsAstray(rows as ReturnType<typeof row>[], () => isLost);
		const move = row("Transfer", "move");
		const all = [taxi, fare("l1"), move, side("l2", "a"), side("l3", "b")];
		expect(said([...all, typed])).toBeNull();
		expect(said([...all, fare("l4")])).toContain("one more of the Expense");
		expect(said([...all, side("l4", "b")])).toContain("more of the Transfer");
		expect(said([fare("l1")])).toContain("has no Expense taxi");
		expect(said([side("l2", "a")])).toContain("has no Transfer move");
		// Of one that nobody can read, or that was given up, nobody knows.
		expect(said([fare("l1")], true)).toBeNull();
	});

	it("the lost deletion of a leg is owed while the phone has its entry as deleted, asked about with that, and a loss by itself", async () => {
		const { keys } = await newWorld(await memoryBackend());
		const entry = (payload: object) =>
			new Map([
				[recordId(p, keys, "Expense", "taxi"), { p: payload as never }],
			]);
		const lost = { table: "Expense", rowId: "taxi", change: "removed" };
		const said = (payload: object, rows: object[] = []) =>
			legDeletion(entry(payload), rows as never, keys, fare("l1").row);
		expect(said({ table: "Expense", id: "taxi", deleted: true })).toBe("waits");
		expect(said({ deleted: true, givenUp: true })).toBeNull();
		expect(said(taxi)).toBeNull();
		expect(said(taxi, [lost])).toBe("asked");
		expect(said(taxi, [{ ...lost, change: "edited" }])).toBeNull();
		expect(said(taxi, [{ ...lost, rowId: "bus" }])).toBeNull();
	});
});

it("a recorded balance the person kept while the phone still had it gives way to a newer one of its day, and to nothing else (seed 10201341)", async () => {
	for (const isNewer of [true, false]) {
		const w = await newWorld(await memoryBackend());
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		const type = async (phone: Phone, balance: string) =>
			ok(await phone.do("accounts.updateBalance", { id: w.id.cash, balance }));
		await type(a, "1285");
		await a.sync();
		await a.restart();
		const watch = createWatch(w, createLineage());
		expect(await watch.look(a)).toBeNull();
		await w.restore(backup);
		// The leg is of no matter here: it goes in again.
		await type(b, "1000");
		if (isNewer) await b.sync();
		await diesOnceAsideIsSet(a);
		const { id, rows } = await choiceOn(a);
		ok(await a.retry(id));
		watch.decide(a, rows, true);
		await a.sync();
		if (!isNewer)
			for (const [record, { table }] of Object.entries(await a.rows()))
				if (table === "AssetSnapshot")
					await a.cache().commit([[`record:${record}`, null]], 1000); // past every turn so far; the phone counts on from there
		await a.restart();
		const said = await watch.look(a);
		if (isNewer) expect(said).toBeNull();
		else expect(said).toContain("AssetSnapshot");
	}
});

it("a row the person said stays is a loss when an old deletion takes it without a word, and none when somebody deleted it since", async () => {
	const w = await newWorld(await memoryBackend());
	const [a, b] = await w.phones(2);
	const lineage = createLineage();
	follow(w, lineage);
	const watch = createWatch(w, lineage);
	const { id } = ok<{ expense: { id: string } }>(
		await a.do("expenses.create", {
			title: "Taxi",
			amount: "100",
			currency: "ARS",
			date: "2026-12-24",
		}),
	).expense;
	await a.sync();
	await b.sync();
	const backup = { wires: await w.pulled(), server: lineage.backup() };
	const restore = async () => {
		await w.restore(backup.wires);
		lineage.restored(backup.server);
	};
	ok(await a.do("expenses.delete", { params: { id } }));
	await a.sync();
	await b.sync();
	await restore();
	await b.sync();
	const { id: name, rows } = await choiceOn(b);
	expect(rows.map((r) => r.change)).toEqual(["removed"]);
	await b.discard(name);
	watch.decide(b, rows, false);
	watch.stays(b, id, recordId(p, w.keys, "Expense", id));
	await b.sync();
	expect(await watch.look(b)).toBeNull();
	await restore();
	const record = recordId(p, w.keys, "Expense", id);
	await w.backend.damage(record);
	const c = await w.fresh();
	await c.discard(record);
	for (const phone of [c, a, b]) await phone.sync();
	// The phone lists it, and then the list loses it, as a fault would.
	expect(await watch.look(b)).toBeNull();
	for (const [key] of await b.actions.entries("aside:"))
		await b.actions.delete(key);
	await b.restart();
	expect(await watch.look(b)).toContain("lost without a word");
	watch.goes(id);
	expect(await watch.look(b)).toBeNull();
});

it("an account that a Keep gives back what it had is held to what it counted then, and one that holds something else is not", async () => {
	const w = await newWorld(await memoryBackend());
	const [a] = await w.phones(1);
	const units = createUnits();
	await units.beforeLoss(a);
	const ledger = (balance: string, countedUnits: string) =>
		Object.values(w.rows)
			.filter(({ table }) => table === "AssetAccount")
			.map(({ table, row }) => ({
				table,
				row: row.id === w.id.cash ? { ...row, balance, countedUnits } : row,
			}));
	const before = ledger("900", "0");
	expect(units.kept(a, before, ledger("1000", "0"))).toBeNull();
	expect(units.kept(a, before, ledger("1000", "5"))).toContain("counts 5");
	expect(units.kept(a, before, ledger("950", "5"))).toBeNull();
	// What it counted before the Keep already was not what its entries say.
	expect(units.kept(a, ledger("900", "5"), ledger("1000", "5"))).toBeNull();
	expect(units.kept(a, ledger("1000", "5"), ledger("1000", "5"))).toBeNull();
	expect(units.undone(before, before)).toBeNull();
	expect(units.undone(before, ledger("900", "5"))).toContain("counts 5");
	expect(units.undone(before, ledger("950", "5"))).toBeNull();
});

it("an account that is put together over two losses may count what its entries say, though a low balance took some of that before the first", async () => {
	const w = await newWorld(await memoryBackend());
	const [a] = await w.phones(1);
	const row = w.rows.find((r) => r.row.id === w.id.cash)?.row;
	const income = wholeRow("AccountLeg", {
		id: "income",
		userId: w.userId,
		accountId: w.id.cash,
		currency: "ARS",
		amount: "0",
		countedUnits: "5",
		source: "INCOME",
		date: "2026-12-20T00:00:00.000Z",
	}).row;
	// Its entry says 5, and it counts 2 of them.
	await w.put({
		[recordId(p, w.keys, "AccountLeg", "income")]: {
			table: "AccountLeg",
			row: income,
		},
		[recordId(p, w.keys, "AssetAccount", w.id.cash)]: {
			table: "AssetAccount",
			row: { ...row, countedUnits: "2" },
		},
	} as never);
	await a.sync();
	const units = createUnits();
	await units.beforeLoss(a);
	const counts = (countedUnits: string) => [
		{ table: "AssetAccount", row: { ...row, countedUnits } },
		{ table: "AccountLeg", row: income },
	];
	const before = [{ table: "AssetAccount", row: { ...row, balance: "900" } }];
	expect(units.kept(a, before, counts("2"))).toBeNull();
	expect(units.kept(a, before, counts("5"))).toContain("counts 5 instead of 2");
	const { cash: from, bank: to } = w.id;
	ok(await a.do("transfers.create", { from, to, amount: "7" }));
	await a.sync();
	await units.beforeLoss(a);
	expect(units.kept(a, before, counts("5"))).toBeNull();
	expect(units.kept(a, before, counts("4"))).toContain("counts 4 instead of 2");
});

/** Taxi was kept and brought the category Trips along; Hotel is in it too. */
function keptTaxi() {
	const at = (table: string, row: SealedRow["row"]) => ({ table, row });
	const trips = at("Category", { id: "trips", name: "Trips" });
	const taxi = at("Expense", {
		id: "taxi",
		title: "Taxi",
		categoryId: "trips",
	});
	const hotel = (categoryId: string | null) =>
		at("Expense", { id: "hotel", title: "Hotel", categoryId });
	const lost = (table: "Expense" | "Category", id: string, mine: object) => ({
		record: id,
		table,
		rowId: id,
		change: "added" as const,
		mine: mine as SealedRow["row"],
		was: null,
		madeAt: [],
	});
	const own = lost("Expense", "taxi", taxi.row);
	const brought = {
		...lost("Category", "trips", trips.row),
		brought: true as const,
	};
	const kept = { rows: [own], before: [], after: [trips, taxi] };
	return { trips, taxi, hotel, own, brought, kept };
}

it("the undo of a Keep is wrong when it leaves what was chosen, changes another row, or takes one without listing it", () => {
	const { trips, taxi, hotel, own, brought, kept } = keptTaxi();
	const how = {
		listed: [own],
		isAtOnce: false,
		isOthers: () => false,
		mayStay: () => false,
	};
	const all = [trips, taxi, hotel("trips")];
	const said = (after: SealedRow[], more: object = {}) =>
		wrongUndo(kept, all, after, { ...how, ...more });
	expect(said([trips, hotel("trips")])).toBeNull();
	expect(said(all)).toContain("leaves Expense:taxi");
	expect(said(all, { isOthers: () => true })).toBeNull();
	const listed = [own, brought];
	expect(said([hotel(null)], { listed })).toContain("changes categoryId");
	expect(said([trips], { listed: [own] })).toContain("takes Expense:hote");
	const alone = (after: SealedRow[], more: object) =>
		wrongUndo(kept, [trips, taxi], after, { ...how, ...more });
	expect(alone([], { listed })).toBeNull();
	expect(alone([], { listed: [own] })).toContain("takes Category:trip");
	const { brought: _mark, ...plain } = brought;
	expect(alone([], { listed: [own, plain] })).toContain("marks Category:trip");
	expect(alone([trips], { isAtOnce: true })).toContain("leaves Category:trip");
	// A kept deletion that took a leg along, which comes back with the expense.
	const leg = { table: "AccountLeg", row: { id: "fare", expenseId: "taxi" } };
	const removed = { ...own, change: "removed" as const, mine: null };
	const deletion = { rows: [removed], before: [taxi, leg], after: [] };
	const back = { ...how, listed: [removed] };
	expect(wrongUndo(deletion, [], [taxi, leg], back)).toBeNull();
	expect(wrongUndo(deletion, [], [taxi, leg, trips], back)).toContain("puts");
	const half = {
		...how,
		listed: [{ ...own, table: "AccountLeg" as const, rowId: "fare" }],
	};
	const both = { rows: half.listed, before: [taxi, leg], after: [taxi, leg] };
	expect(wrongUndo(both, [taxi, leg], [taxi], half)).toContain(
		"without its leg",
	);
	const isKept = (id: string) => id === "taxi";
	expect(wrongUndo(both, [taxi, leg], [taxi], { ...half, isKept })).toBeNull();
	const lone = { ...both, before: [taxi] };
	expect(wrongUndo(lone, [taxi, leg], [taxi], half)).toBeNull();
	const unseen = { ...deletion, before: [] };
	expect(wrongUndo(unseen, [], [taxi], back)).toBeNull();
	expect(wrongUndo(unseen, [], [taxi, leg], back)).toContain("puts");
	const mayStay = () => true;
	expect(alone([trips], { isAtOnce: true, mayStay })).toBeNull();
	// A category that was deleted is back in an entry that was on no screen then
	// (seed 18001898), and in no entry that was there without it, nor another one.
	const gone = { ...own, table: "Category" as const, rowId: "trips" };
	const out = { ...gone, change: "removed" as const, mine: null };
	const at = (more: object) => ({
		rows: [out],
		before: [],
		after: [],
		...more,
	});
	const again = { ...how, listed: [out] };
	const filed = [trips, hotel("trips")];
	expect(wrongUndo(at({}), [hotel(null)], filed, again)).toBeNull();
	const shown = at({ before: [trips, hotel(null)], after: [hotel(null)] });
	expect(wrongUndo(shown, [hotel(null)], filed, again)).toContain("changes");
	const other = [trips, hotel("food")];
	expect(wrongUndo(at({}), [hotel(null)], other, again)).toContain("changes");
});

it("a Keep may only be refused for what can be seen in the rows, and the model finds it itself", () => {
	const { trips, taxi, own } = keptTaxi();
	const isUnread = (_name: string) => false;
	const how = { copies: [] as SealedRow[], isUnread };
	const why = (
		rows: SetAsideRow[],
		now: SealedRow[],
		code: string,
		more: Partial<typeof how> = {},
	) => reasonAgainstKeep(rows, now, { ...how, code, ...more });
	const leg = {
		table: "AccountLeg",
		row: { id: "leg", expenseId: "taxi", accountId: "cash", amount: "-1" },
	};
	const cash = { table: "AssetAccount", row: { id: "cash" } };
	const of = (
		one: SealedRow,
		more: Partial<SetAsideRow> = {},
	): SetAsideRow => ({
		...own,
		table: one.table as "Expense",
		rowId: `${one.row.id}`,
		change: "added",
		mine: one.row,
		was: null,
		...more,
	});
	// No reason at all, whatever the code says.
	for (const code of [
		"cannot_keep",
		"not_found",
		"record_unreadable",
		"changed_since",
		"internal",
	])
		expect(why([of(taxi), of(leg)], [trips, cash], code), code).toBeNull();
	expect(why([of(leg)], [cash], "cannot_keep")).toContain("nowhere");
	expect(
		why([of(leg)], [cash], "cannot_keep", { copies: [taxi, trips] }),
	).toBeNull();
	expect(why([of(taxi, { change: "edited" })], [trips], "not_found")).toContain(
		"nowhere",
	);
	const all = { isUnread: () => true };
	expect(why([of(leg)], [cash, taxi], "record_unreadable", all)).toContain(
		"nobody",
	);
	const moves = of(leg, { change: "removed", mine: null, was: leg.row });
	const cashOnly = { isUnread: (name: string) => name.endsWith(":cash") };
	expect(why([moves], [taxi], "record_unreadable", cashOnly)).toContain("cash");
	// The entry has another leg by now, which is no reason for any other code.
	const other = { table: "AccountLeg", row: { ...leg.row, id: "other" } };
	const now = [cash, taxi, trips, other];
	expect(why([of(leg)], now, "changed_since")).toContain("another leg");
	expect(why([of(leg)], now, "cannot_keep")).toBeNull();
	// A transfer without one of its legs.
	const move = {
		table: "Transfer",
		row: { id: "move", fromAccountId: "cash", toAccountId: "cash" },
	};
	expect(why([of(move)], [cash], "cannot_keep")).toContain("no leg");
	const side = {
		table: "AccountLeg",
		row: { id: "side", transferId: "move", accountId: "cash" },
	};
	expect(why([of(move), of(side)], [cash], "cannot_keep")).toBeNull();
	// A deletion of what a row that stays uses.
	const goes = of(cash, { change: "removed", mine: null, was: cash.row });
	expect(why([goes], [cash, taxi, leg], "cannot_keep")).toContain("uses");
	const both = [goes, of(leg, { change: "removed", mine: null, was: leg.row })];
	expect(why(both, [cash, taxi, leg], "cannot_keep")).toBeNull();
	const budget = { table: "BudgetMovement", row: { id: "move" } };
	expect(why([of(budget)], [], "not_enough_left")).toContain("budget");
	expect(why([of(taxi)], [trips], "not_enough_left")).toBeNull();
});

it("the undo of a Keep may leave a row that a restore brought back before the Keep, and none that the Keep put in (seed 22000902)", async () => {
	const w = await newWorld(await memoryBackend());
	const [a] = await w.phones(1);
	const lineage = createLineage();
	follow(w, lineage);
	const backup = async () => ({
		wires: await w.pulled(),
		server: lineage.backup(),
	});
	const restore = async ({
		wires,
		server,
	}: Awaited<ReturnType<typeof backup>>) => {
		await w.restore(wires);
		lineage.restored(server);
	};
	const none = await backup();
	const money = { from: w.id.cash, to: w.id.bank };
	const at = w.tick();
	const move = async (amount: string) =>
		ok<{ id: string }>(
			await a.do("transfers.create", { ...money, amount }, { at }),
		).id;
	const back = await move("12");
	await a.sync();
	const half = await backup();
	const own = await move("33");
	await a.sync();
	await restore(none);
	await a.sync();
	await restore(half);
	const { id, rows } = await choiceOn(a);
	const shown = () => a.read<SealedRow[]>("test.ledger");
	const [before, writes] = [await shown(), lineage.count()];
	const kept = ok<{ undo: string }>(await a.retry(id));
	const choice = { rows, before, after: await shown() };
	await a.sync();
	const isOthers = (rowId: string) =>
		rows.some((x) => x.rowId === rowId && lineage.hadBefore(x.record, writes));
	expect([back, own].map(isOthers)).toEqual([true, false]);
	const then = await shown();
	ok(await a.do("sync.undo", { token: kept.undo }));
	const [listed, after] = [(await choiceOn(a)).rows, await shown()];
	const how = { listed, isAtOnce: false, isOthers, mayStay: () => false };
	expect(wrongUndo(choice, then, after, how)).toBeNull();
	// The 33 stays too, as a fault of the phone would leave it.
	expect(wrongUndo(choice, then, then, how)).toContain("leaves");
	const without = then.filter(
		({ row }) => ![row.id, row.transferId].includes(own),
	);
	expect(wrongUndo(choice, then, without, how)).toBeNull();
	// Nor is it there by itself once a restore took it again.
	await restore(none);
	await a.sync();
	expect(isOthers(back)).toBe(false);
});

it("the undo of a Keep may only be refused for what can be seen in the rows", () => {
	const { trips, taxi, hotel, own, kept } = keptTaxi();
	const how = { code: "changed_since", isPartial: false };
	const now = [trips, taxi, hotel("trips")];
	// Hotel uses what came along, which is no reason to keep Taxi.
	expect(reasonAgainst(kept, now, how)).toBeNull();
	expect(reasonAgainst(kept, now, { ...how, isOthers: true })).toContain("too");
	const edited = { ...taxi, row: { ...taxi.row, title: "Cab" } };
	expect(reasonAgainst(kept, [trips, edited], how)).toContain("changed");
	const leg = {
		table: "AccountLeg",
		row: { id: "leg", accountId: "cash", expenseId: "taxi" },
	};
	const used = { ...how, code: "still_used" };
	expect(reasonAgainst(kept, [...now, leg], used)).toContain("uses");
	expect(reasonAgainst(kept, [...now, leg], how)).toBeNull();
	expect(reasonAgainst(kept, now, used)).toBeNull();
	// A group and its main envelope: kept as two they keep each other for good,
	// and one that came along with the other goes with it.
	const group = {
		table: "EnvelopeGroup",
		row: { id: "group", mainEnvelopeId: "jar" },
	};
	const main = { table: "Envelope", row: { id: "jar", groupId: "group" } };
	const keptOf = (of: SealedRow, more: SealedRow[]) => {
		const table = of.table as "Envelope";
		const row = { ...own, table, rowId: `${of.row.id}`, mine: of.row };
		return { rows: [row], before: [], after: [of, ...more] };
	};
	const both = [group, main];
	const one = keptOf(group, []);
	expect(reasonAgainst(one, both, used)).toContain("uses");
	const standing = [keptOf(main, [group])];
	expect(reasonAgainst(one, both, { ...used, standing })).toBeNull();
	// Another Keep that has both can be taken back first.
	const has = [
		{
			...keptOf(main, [group]),
			rows: [...keptOf(main, []).rows, ...keptOf(group, []).rows],
		},
	];
	expect(reasonAgainst(one, both, { ...used, standing: has })).not.toBeNull();
	// What was there before the Keep stays, though the choice lists it too.
	const found = { ...one, before: [main], rows: has[0]?.rows ?? [] };
	expect(reasonAgainst(found, both, used)).toContain("uses");
	expect(reasonAgainst({ ...found, before: [] }, both, used)).toBeNull();
	// Somebody filed an expense under a category while that was kept (seed 24010887).
	const kind = { table: "Category" as const, rowId: "trips", mine: trips.row };
	const during = keptOf(trips, [hotel("trips")]);
	const category = { ...during, rows: [{ ...own, ...kind }] };
	const shown = [trips, hotel("trips")];
	expect(reasonAgainst(category, shown, used)).toBeNull();
	const isAlone = false;
	expect(reasonAgainst(category, shown, { ...used, isAlone })).toContain(
		"uses Category:trip",
	);
	// In its way when it was sent, and taken back after it.
	const takenBack = [keptOf(main, [group])];
	expect(reasonAgainst(one, [group], used)).toBeNull();
	expect(reasonAgainst(one, [group], { ...used, takenBack })).toContain("used");
	const turned = keptOf(main, []);
	for (const row of turned.rows) row.change = "edited" as never;
	const there = { ...turned, before: [main] };
	expect(reasonAgainst(there, both, used)).toBeNull();
	expect(reasonAgainst(turned, both, used)).toContain("uses");
	const isRestored = true;
	expect(reasonAgainst(there, both, { ...used, isRestored })).toContain("uses");
	// When it was sent a restore had taken the row, which is there again (seed 25000684).
	const none = { ...how, code: "not_found", isLater: true };
	expect(reasonAgainst(there, both, { ...none, isRestored })).toContain(
		"taken",
	);
	expect(reasonAgainst(there, both, none)).toBeNull();
	expect(reasonAgainst(one, both, { ...none, isRestored })).toBeNull();
	// The other one only changed the row: that can go first.
	const only = { ...keptOf(main, [group]), rows: turned.rows };
	expect(reasonAgainst(one, both, { ...used, standing: [only] })).toContain(
		"uses",
	);
	const since = { ...used, standing, isRestored };
	expect(reasonAgainst(one, both, since)).not.toBeNull();
	const rots = true;
	expect(reasonAgainst(one, both, { ...used, standing, rots })).not.toBeNull();
	expect(reasonAgainst(keptOf(group, [main]), both, used)).toBeNull();
	// A kept deletion of an account took a leg: without its expense that cannot come back.
	const gone = (table: "AssetAccount" | "AccountLeg", row: { id: string }) => ({
		record: row.id,
		table,
		rowId: row.id,
		change: "removed" as const,
		mine: null,
		was: row,
		madeAt: [],
	});
	const jar = { id: "jar", name: "Jar" };
	const fare = { id: "fare", accountId: "jar", expenseId: "taxi" };
	const before = [
		taxi,
		{ table: "AssetAccount", row: jar },
		{ table: "AccountLeg", row: fare },
	];
	const deleted = {
		rows: [gone("AssetAccount", jar), gone("AccountLeg", fare)],
		before,
		after: [taxi],
	};
	const cannot = { ...how, code: "cannot_keep" };
	expect(reasonAgainst(deleted, [taxi], cannot)).toBeNull();
	expect(reasonAgainst(deleted, [], cannot)).toBe("Expense:taxi is gone since");
	const unseen = { ...deleted, before: [] };
	expect(reasonAgainst(unseen, [], cannot)).toBe("Expense:taxi is gone since");
	// Nor what the choice deletes when it was gone before the Keep already.
	const halfGone = { ...deleted, before: before.filter((x) => x.row !== jar) };
	expect(reasonAgainst(halfGone, [taxi], cannot)).toBe(
		"AssetAccount:jar is gone since",
	);
	// Written once more by somebody, with nothing new in it.
	const again = now.map((x) =>
		x.row.id === "taxi" ? { ...x, row: { ...x.row, updatedAt: "later" } } : x,
	);
	const changed = { ...how, code: "changed_since" };
	expect(reasonAgainst(kept, now, changed)).toBeNull();
	expect(reasonAgainst(kept, again, changed)).toContain("written since");
	expect(reasonAgainst(kept, again, cannot)).toBeNull();
	const unread = { ...how, code: "record_unreadable" };
	expect(reasonAgainst(kept, now, unread)).toBeNull();
	expect(reasonAgainst(kept, now, { ...unread, isPartial: true })).toBe(
		"unreadable",
	);
});

/** Who saw what, told of every upload and restore as a random round tells it. */
function followSeen(w: World) {
	const seen = createSeen(() => w.keys);
	const { writes } = w.vault;
	w.vault.writes = async (batch) => {
		const answer = await writes(batch);
		seen.wrote(batch.writes);
		return answer;
	};
	return {
		...seen,
		async restore(wires: Awaited<ReturnType<World["pulled"]>>) {
			await w.restore(wires);
			seen.restored(wires);
		},
	};
}
const lunchIs = (w: World, amount: string, title = "Lunch") => ({
	id: w.id.lunch,
	title,
	amount,
	currency: "ARS",
	date: "2026-12-23",
});
const lunchOf = (w: World) => recordId(p, w.keys, "Expense", w.id.lunch);
/** The list loses what was set aside, as a fault of the phone would. */
async function loseList(phone: Phone) {
	for (const [key] of await phone.actions.entries("aside:"))
		await phone.actions.delete(key);
	await phone.restart();
}

describe("who saw what", () => {
	/** A and C had 900,000, a restore took it, and B wrote 1 since. */
	async function lostEdit() {
		const w = await newWorld(await memoryBackend());
		const seen = followSeen(w);
		const [a, b] = await w.phones(2);
		const c = await w.fresh();
		const backup = await w.pulled();
		ok(await a.do("expenses.update", lunchIs(w, "900000")));
		for (const phone of [a, c]) await phone.sync();
		for (const phone of [a, c]) expect(await seen.look(phone)).toEqual({});
		return { w, a, b, c, seen, backup };
	}

	it("an edit that gave way to one made without it is a loss, and one made by somebody who had it is none (E)", async () => {
		for (const isRestored of [true, false]) {
			const { w, a, b, seen, backup } = await lostEdit();
			if (isRestored) await seen.restore(backup);
			await b.sync();
			for (const amount of ["1", "2"]) {
				ok(await b.do("expenses.update", lunchIs(w, amount)));
				await b.sync();
			}
			await a.sync();
			expect(await a.issues()).toHaveLength(isRestored ? 1 : 0);
			await loseList(a);
			expect(await seen.look(a)).toEqual(
				isRestored
					? {
							lost: {
								record: lunchOf(w),
								what: expect.stringContaining("edited Expense"),
							},
						}
					: {},
			);
		}
	});

	it("a choice about rows that whoever wrote what is there had seen is one too many (T2)", async () => {
		const { w, a, c, seen, backup } = await lostEdit();
		ok(await a.do("expenses.update", lunchIs(w, "950000")));
		await a.sync();
		await seen.restore(backup);
		await a.sync();
		const choice = await choiceOn(a);
		expect(await seen.look(a)).toEqual({});
		ok(await a.retry(choice.id));
		seen.decide(choice.rows, true);
		// Under the number the 900,000 had, which it was made from.
		await a.sync();
		const { row: mine } = (await c.rows())[lunchOf(w)] as SealedRow;
		await c.sync();
		expect(await c.issues()).toEqual([]);
		expect(await seen.look(c)).toEqual({});
		// As a phone would list it that did not ask what the other one had seen.
		const rows = choice.rows.map((row) => ({ ...row, mine, madeAt: [] }));
		await c.actions.set(
			"aside:x",
			JSON.stringify({ ...choice, id: "x", rows }),
		);
		await c.restart();
		expect(await seen.look(c)).toEqual({
			needless: expect.stringContaining("edited Expense"),
		});
	});

	it("a write that runs again after a restore has seen what it goes over by then (seed 24000005)", async () => {
		const w = await newWorld(await memoryBackend());
		const seen = followSeen(w);
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		const offline = async () => {
			throw new Error("offline");
		};
		expect(await seen.look(a)).toEqual({});
		// The older change, so the other one stays.
		ok(await b.do("expenses.update", lunchIs(w, "31")));
		// Stored, and the phone does not hear of it.
		ok(await a.do("expenses.update", lunchIs(w, "19")));
		a.faults.writes = async (batch) => {
			await w.vault.writes(batch);
			a.faults.changes = offline;
			return offline();
		};
		await a.sync();
		await seen.restore(backup);
		await b.sync();
		a.faults.changes = undefined;
		a.faults.writes = offline;
		await a.sync();
		expect(await seen.look(a)).toEqual({});
		a.faults.writes = undefined;
		for (let n = 0; n < 2; n++) await a.sync();
		expect(
			(await a.read<{ amount: string }>("expenses.get", { id: w.id.lunch }))
				.amount,
		).toBe("19");
		expect(await seen.look(a)).toEqual({});
	});

	it("a Keep that brings back a row another restore took since is no answer about that row, and the model says why (seed 24060144)", async () => {
		const w = await newWorld(await memoryBackend());
		const seen = followSeen(w);
		const [a] = await w.phones(1);
		const empty = await w.pulled();
		const { id } = ok<{ id: string }>(
			await a.do("categories.create", { name: "Fares" }),
		);
		await a.sync();
		expect(await seen.look(a)).toEqual({});
		const there = await w.pulled();
		ok(await a.do("categories.update", { id, name: "Rides" }));
		const taxi = { ...spend(w, "Taxi", "5"), categoryId: id };
		ok(await a.do("expenses.create", taxi));
		await a.sync();
		expect(await seen.look(a)).toEqual({});
		await seen.restore(there);
		await a.sync();
		expect(await seen.look(a)).toEqual({});
		for (const one of await a.issues()) {
			if (one.kind !== "set_aside") continue;
			ok(await a.retry(one.id));
			seen.decide(one.rows, true);
		}
		await seen.restore(empty);
		await a.sync();
		expect(await seen.look(a)).toEqual({
			needless: expect.stringContaining("added Category"),
			excuse: "a Keep that was sent after another restore",
		});
	});

	it("what was let go of, or is listed, on another phone is no loss here", async () => {
		for (const how of ["let go of", "listed there", "nobody asked"]) {
			const { w, a, b, c, seen, backup } = await lostEdit();
			await seen.restore(backup);
			await b.sync();
			ok(await b.do("expenses.update", lunchIs(w, "12.5", "Lunch 2")));
			await b.sync();
			await a.sync();
			const choice = await choiceOn(a);
			await seen.look(a);
			if (how === "let go of") seen.decide(choice.rows, false);
			if (how !== "listed there") await loseList(a);
			// What C lists itself is gone too: only the word on the other phone counts.
			await c.sync();
			await loseList(c);
			expect(await seen.look(c), how).toEqual(
				how === "nobody asked"
					? {
							lost: {
								record: lunchOf(w),
								what: expect.stringContaining("edited Expense"),
							},
						}
					: {},
			);
		}
	});

	it("what was set aside by a sync that died is judged once the server's rows are in", async () => {
		const { w, a, b, seen, backup } = await lostEdit();
		await seen.restore(backup);
		await b.sync();
		ok(await b.do("expenses.update", lunchIs(w, "12.5", "Lunch 2")));
		await b.sync();
		await diesOnceAsideIsSet(a);
		expect((await a.issues()).map(({ kind }) => kind)).toEqual(["set_aside"]);
		expect(await seen.look(a)).toEqual({});
		await a.sync();
		expect(await seen.look(a)).toEqual({});
	});

	it("a name that whoever wrote the next one had seen is no loss, though the copy with a later balance was not", async () => {
		const w = await newWorld(await memoryBackend());
		const seen = followSeen(w);
		const [a, b] = await w.phones(2);
		ok(await a.do("accounts.update", { id: w.id.cash, name: "Wallet" }));
		await a.sync();
		const wires = await w.pulled();
		await b.sync();
		ok(
			await a.do("expenses.create", {
				title: "Taxi",
				amount: "5",
				currency: "ARS",
				date: "2026-12-24",
				accountId: w.id.cash,
			}),
		);
		await a.sync();
		expect(await seen.look(a)).toEqual({});
		await seen.restore(wires);
		await b.sync();
		for (const name of ["Purse", "Pouch"]) {
			ok(await b.do("accounts.update", { id: w.id.cash, name }));
			await b.sync();
		}
		await a.sync();
		expect(await seen.look(a)).toEqual({});
		// Something of the account was not seen, and the list can't say which column:
		// the name is asked about beside the taxi (threat-model.md, section 6).
		const tables = (await a.issues()).flatMap((i) =>
			i.kind === "set_aside" ? i.rows.map(({ table }) => table) : [],
		);
		expect(tables).toEqual(expect.arrayContaining(["AssetAccount", "Expense"]));
	});

	it("a deletion that is taken back in a vault that never had the row is no loss (seed 16100151)", async () => {
		const w = await newWorld(await memoryBackend());
		const seen = followSeen(w);
		const [a] = await w.phones(1);
		const before = await w.pulled();
		const taxi = { currency: "ARS", date: "2026-12-24", amount: "5" };
		const made = await a.do("expenses.create", { ...taxi, title: "Taxi" });
		const { id } = ok<{ expense: { id: string } }>(made).expense;
		await a.sync();
		const { undo } = ok<{ undo: string }>(
			await a.do("expenses.delete", { params: { id } }),
		);
		await a.sync();
		expect(await seen.look(a)).toEqual({});
		ok(await a.do("expenses.undo", { token: undo }));
		await seen.restore(before);
		await a.sync();
		expect(await a.issues()).toEqual([]);
		expect(await seen.look(a)).toEqual({});
	});

	it("a leg that goes back with its entry is no loss of its deletion: its account asks (seed 18010033)", async () => {
		const w = await newWorld(await memoryBackend());
		const seen = followSeen(w);
		const [a, b] = await w.phones(2);
		const taxi = { currency: "ARS", date: "2026-12-24", amount: "5" };
		const made = await a.do("expenses.create", {
			...{ ...taxi, title: "Taxi", accountId: w.id.cash },
		});
		const { id } = ok<{ expense: { id: string } }>(made).expense;
		await a.sync();
		await b.sync();
		ok(await a.do("expenses.delete", { params: { id } }));
		await a.sync();
		// Under another key id, so it waits for the person's word.
		const record = recordId(p, w.keys, "Expense", id);
		await w.backend.damage(record, { key: true });
		for (let n = 0; n < 2; n++) await b.sync();
		expect(await seen.look(b)).toEqual({});
		// Nor can anybody read the leg's deletion by then: a copy of the leg goes back.
		const leg = (await b.cache().entries("record:")).find(
			([, text]) => JSON.parse(text).had,
		)?.[0];
		const name = String(leg).slice("record:".length);
		await w.backend.damage(name, { key: true });
		for (let n = 0; n < 2; n++) await b.sync();
		await b.discard(record);
		await b.sync();
		// The entry goes back with the question. Its leg waits for a word of its own,
		// as it is under another key id too, and follows then.
		await b.discard(name);
		for (let n = 0; n < 2; n++) await b.sync();
		const legs = Object.values(await b.rows()).filter(
			({ table }) => table === "AccountLeg",
		);
		expect(legs).toHaveLength(1);
		expect((await b.issues()).map(({ kind }) => kind)).toEqual([
			"check_balance",
		]);
		expect(await seen.look(b)).toEqual({});
	});
});

it("a loss somebody let go of on one phone is owed on no other, nor is what it was made from", async () => {
	for (const word of ["let go of", "kept"] as const)
		for (const isNewer of [false, true]) {
			const w = await newWorld(await memoryBackend());
			const [a, c] = await w.phones(2);
			const lineage = createLineage();
			follow(w, lineage);
			const backup = { wires: await w.pulled(), server: lineage.backup() };
			const taxi = { amount: "27", currency: "ARS", date: "2026-12-24" };
			const made = await a.do("expenses.create", { ...taxi, title: "Taxi" });
			const { id } = ok<{ expense: { id: string } }>(made).expense;
			await a.sync();
			await c.sync();
			if (isNewer) {
				ok(await a.do("expenses.update", { ...taxi, id, title: "Cab" }));
				await a.sync();
			}
			const watch = createWatch(w, lineage);
			for (const phone of [a, c]) expect(await watch.look(phone)).toBeNull();
			await w.restore(backup.wires);
			lineage.restored(backup.server);
			await a.sync();
			expect(await watch.look(a)).toBeNull();
			watch.decide(a, (await choiceOn(a)).rows, word === "kept");
			await c.sync();
			await loseList(c);
			const said = await watch.look(c);
			if (word === "let go of") expect(said).toBeNull();
			else expect(said).toContain("lost without a word");
		}
});

it("a deletion by somebody who never saw an edit is no reason not to list it, whatever its time says", async () => {
	for (const isSeen of [true, false]) {
		const w = await newWorld(await memoryBackend());
		const [a, b] = await w.phones(2);
		const lineage = createLineage();
		follow(w, lineage);
		const backup = { wires: await w.pulled(), server: lineage.backup() };
		ok(await a.do("expenses.update", lunchIs(w, "900000")));
		await a.sync();
		const lunch = recordId(p, w.keys, "Expense", w.id.lunch);
		const { row } = (await a.rows())[lunch] as SealedRow;
		if (!isSeen) {
			await w.restore(backup.wires);
			lineage.restored(backup.server);
		}
		await b.sync();
		ok(await b.do("expenses.delete", { params: { id: w.id.lunch } }));
		await b.sync();
		await a.sync();
		const listed = {
			record: lunch,
			table: "Expense",
			rowId: w.id.lunch,
			change: "added",
			mine: row,
			was: null,
			madeAt: [],
		} as SetAsideRow;
		const watch = createWatch(w, lineage);
		expect(await watch.isNeedless(a, listed)).toBe(isSeen);
	}
});

/**
 * An expense of 39 is on both phones, and the clocks go back an hour. A makes it
 * 28, and a restore takes that. B, which has the 39, makes it 15 and then deletes
 * it. A time never goes back, so the edit and the deletion have the same one.
 */
async function editUnderDeletion({ hoursBack = 1 } = {}) {
	const { r } = await openRound(578);
	const { w, phones } = r;
	const [a, b] = phones;
	for (const phone of phones) await phone.sync();
	const made = await a.do("expenses.create", spend(w, "Taxi", "39"));
	const { id } = ok<{ expense: { id: string } }>(made).expense;
	for (const phone of phones) await phone.sync();
	const backup = await backUp(r);
	w.wait(-hoursBack * 3_600_000);
	const edit = (amount: string) => ({ ...spend(w, "Taxi", amount), id });
	ok(await a.do("expenses.update", edit("28")));
	await a.sync();
	await look(r, a);
	await w.restore(backup.wires);
	r.lineage.restored(backup.server);
	r.restores++;
	await b.sync();
	ok(await b.do("expenses.update", edit("15")));
	await b.sync();
	ok(await b.do("expenses.delete", { params: { id } }));
	await b.sync();
	const taxi = recordId(p, w.keys, "Expense", id);
	const timeOn = async (phone: Phone) => {
		const [[, text = ""] = []] = await phone.cache().entries(`record:${taxi}`);
		return JSON.parse(text).p.times.row;
	};
	expect((await timeOn(a)) === (await timeOn(b))).toBe(hoursBack > 0);
	await a.sync();
	expect((await choiceOn(a)).rows.map((x) => x.change)).toContain("added");
	// As it was before a version said what its writer had seen.
	await loseList(a);
	return { r, a };
}

it("a row this phone deleted is no loss when a restore takes it, and is one when it had the row again since (seed 27000043)", async () => {
	for (const isKept of [false, true]) {
		const { r } = await openRound(46);
		const { w, phones } = r;
		const [a, b] = phones;
		const syncs = async () => {
			for (const phone of [a, b, a, b]) await phone.sync();
		};
		const goBack = async ({ wires, server }: typeof without) => {
			await w.restore(wires);
			r.seen.restored(wires);
			r.lineage.restored(server);
			r.restores++;
		};
		await syncs();
		const without = await backUp(r);
		await act(r, a, undefined, "expense");
		await syncs();
		const [one] = [...r.saved.values()];
		if (!one) throw new Error("No expense");
		const has = async (phone: Phone) =>
			Object.values(await phone.rows()).some(({ row }) => row.id === one.id);
		const withIt = await backUp(r);
		await look(r, a);
		r.about = one;
		await act(r, a, undefined, "delete");
		if (isKept) {
			await syncs();
			expect(await has(a)).toBe(false);
			// A restore takes the deletion, and B, who had heard of it, says that the row stays.
			await goBack(withIt);
			await b.sync();
			await b.discard((await choiceOn(b)).id);
			await syncs();
			expect(await a.issues()).toEqual([]);
			expect(await has(a)).toBe(true);
			await look(r, a);
		} else {
			// Its deletion is damaged before A pulls that, so A goes by its own copy.
			a.faults.writes = async (batch) => {
				a.faults.writes = undefined;
				await w.vault.writes(batch);
				await w.backend.damage(recordId(p, w.keys, "Expense", one.id));
				throw new Error("the answer is lost");
			};
			await a.sync();
			// And can't send that yet.
			a.faults.writes = async () => {
				throw new Error("offline");
			};
			await a.sync();
			await look(r, a);
			a.faults.writes = undefined;
			expect(await has(a)).toBe(false);
		}
		await goBack(without);
		await a.sync();
		expect(await has(a)).toBe(false);
		await loseList(a);
		if (isKept)
			await expect(look(r, a)).rejects.toThrow(
				"lost without a word added Expense",
			);
		else await look(r, a);
	}
});

it("an account deleted over an older copy that went back is asked about by whoever had a newer balance, and one deleted by somebody who had it is not (seed 24050908)", async () => {
	for (const isSeen of [true, false]) {
		const w = await newWorld(await memoryBackend());
		const [a, b] = await w.phones(2);
		const lineage = createLineage();
		follow(w, lineage);
		ok(await a.do("expenses.create", spend(w, "Taxi", "38")));
		await a.sync();
		const cash = recordId(p, w.keys, "AssetAccount", w.id.cash);
		if (!isSeen) await w.backend.damage(cash);
		await b.sync();
		ok(await b.do("accounts.delete", { id: w.id.cash }));
		await b.sync();
		await a.sync();
		const rows = (await a.issues()).flatMap((i) =>
			i.kind === "set_aside" ? i.rows : [],
		);
		const asked = rows.filter(({ record }) => record === cash);
		expect(asked).toHaveLength(isSeen ? 0 : 1);
		const watch = createWatch(w, lineage);
		for (const row of asked) expect(await watch.isNeedless(a, row)).toBe(false);
	}
});

it("an edit a restore took, under a deletion by somebody who never saw it, is wrong in every round, whatever the clocks did (E, seed 20000578)", async () => {
	for (const hoursBack of [0, 1]) {
		const { r, a } = await editUnderDeletion({ hoursBack });
		await expect(look(r, a)).rejects.toThrow(
			"lost without a word added Expense",
		);
		expect(r.tally.limits).toEqual([]);
	}
});

it("a leg is no loss where its entry has another one that moves the same money, and is one where it has none (seed 24010637)", async () => {
	for (const isMoved of [true, false]) {
		const w = await newWorld(await memoryBackend());
		const [a] = await w.phones(1);
		const { expense } = ok<{ expense: { id: string } }>(
			await a.do("expenses.create", spend(w, "Taxi", "38")),
		);
		await a.sync();
		const backup = await w.pulled();
		const { undo } = ok<{ undo: string }>(
			await a.do("expenses.delete", { params: { id: expense.id } }),
		);
		// Taken back, it has a leg of its own.
		ok(await a.do("expenses.undo", { token: undo }));
		await a.sync();
		const watch = createWatch(w, createLineage());
		expect(await watch.look(a)).toBeNull();
		const legs = async () =>
			Object.entries(await a.rows()).filter(
				([, { table }]) => table === "AccountLeg",
			);
		const [[mine] = [""]] = await legs();
		await w.restore(backup);
		await a.sync();
		for (const [key] of await a.actions.entries("aside:"))
			await a.actions.delete(key);
		await a.restart();
		const [[theirs] = [""]] = await legs();
		expect(theirs).not.toBe(mine);
		if (!isMoved) {
			const all = await a.cache().entries("record:");
			const gone = all.filter(([key]) => key === `record:${theirs}`);
			await a.cache().commit(
				gone.map(([key]) => [key, null]),
				1000,
			);
			await a.restart();
		}
		const said = await watch.look(a);
		// The deletion of the first leg is lost all the same, and is said before.
		const isLost = !!said?.includes("a row, and it is gone");
		expect(isLost, String(said)).toBe(!isMoved);
	}
});

it("a row that a Keep only brought along is no loss while the choice has its copy, and is one without (seed 21000245)", async () => {
	const w = await newWorld(await memoryBackend());
	const [a] = await w.phones(1);
	const empty = await w.pulled();
	const made = await a.do("categories.create", { name: "Fares" });
	const { id } = ok<{ id: string }>(made);
	await a.sync();
	const there = await w.pulled();
	const taxi = { ...spend(w, "Taxi", "5"), categoryId: id };
	ok(await a.do("expenses.create", taxi));
	await a.sync();
	await w.restore(there);
	await a.sync();
	// Only the taxi is lost. Then its category is gone too, and the phone's copy of that.
	const { rows } = await choiceOn(a);
	expect(rows.map((r) => r.table).sort()).toEqual(["AccountLeg", "Expense"]);
	await w.restore(empty);
	await a.wipeCache();
	for (let n = 0; n < 6; n++) {
		await a.sync();
		const older = (await a.issues()).find((i) => i.kind === "older");
		if (older) await a.discard(older.id);
	}
	const [[key, text] = ["", ""]] = await a.actions.entries("aside:");
	const { parents, ...one } = JSON.parse(text);
	const fares = parents.find((x: { id: string }) => x.id === id);
	const record = recordId(p, w.keys, "Category", id);
	const along = { record, table: "Category", rowId: id, change: "added" };
	const watch = createWatch(w, createLineage());
	for (const [brought, copies, isLoss] of [
		[true, parents, false],
		[true, [], true],
		[undefined, parents, true],
	] as const) {
		await a.actions.set(key, JSON.stringify({ ...one, parents: copies }));
		const lost = { ...along, mine: fares.row, was: null, madeAt: [] };
		watch.owesAgain(a, [{ ...lost, brought } as SetAsideRow]);
		const said = await watch.look(a);
		if (isLoss) expect(said).toContain("lost without a word: Category");
		else expect(said).toBeNull();
	}
});

it("the undo of a kept transfer reads its own rows and the accounts it moves, so a record of any of them explains a refusal, and no other (seed 54)", () => {
	const at = { was: null, madeAt: [] };
	const move = { id: "move", fromAccountId: "bank", toAccountId: "cash" };
	const leg = { id: "leg", transferId: "move", accountId: "bank" };
	const rows = [
		{
			...{ ...at, record: "r1", table: "Transfer", rowId: "move" },
			...{ change: "added", mine: move },
		},
		{
			...{ ...at, record: "r2", table: "AccountLeg", rowId: "leg" },
			...{ change: "added", mine: leg },
		},
	] as SetAsideRow[];
	expect([...new Set(readBy({ rows }))].sort()).toEqual([
		"AccountLeg:leg",
		"AssetAccount:bank",
		"AssetAccount:cash",
		"Transfer:move",
	]);
});
