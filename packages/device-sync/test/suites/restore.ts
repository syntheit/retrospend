/** What a phone does after the server was restored: what is lost is set aside, and the person keeps or discards it. */
import { expect, it } from "vitest";
import { countUnsent } from "../../src/action-log";
import { headId, recordId } from "../../src/records";
import type { Issue, SetAsideRow } from "../../src/types";
import { wholeRow } from "../fake-db";
import { balanceOf, books, makesHead, spend, titles } from "../ledger";
import {
	Crash,
	type NewWorld,
	ok,
	type Phone,
	p,
	type SealedRow,
	type World,
} from "../world";

type Choice = Extract<Issue, { kind: "set_aside" }>;
/** The accounts that are asked about; the person says of each that it is right. */
async function sayRight(phone: Phone): Promise<string[]> {
	const asked: string[] = [];
	for (const issue of await phone.issues()) {
		if (issue.kind !== "check_balance") continue;
		await phone.store.discard(issue.id, issue.kind, issue.seen);
		asked.push(issue.account.id);
	}
	return asked;
}
const choices = async (phone: Phone) =>
	(await phone.issues()).filter((i): i is Choice => i.kind === "set_aside");
const tablesOf = ({ rows }: { rows: SetAsideRow[] }) =>
	rows.map((r) => r.table).sort();
const make = async (phone: Phone, route: string, input: object) =>
	ok<{ id: string; expense: { id: string }; undo: string }>(
		await phone.do(route, input),
	);
const lunch = (w: World, over: object) => ({
	id: w.id.lunch,
	title: "Lunch",
	amount: "12.5",
	currency: "ARS",
	date: "2026-12-23",
	...over,
});
const row = async (phone: Phone, id: string) =>
	Object.values(await phone.rows()).find((r) => r.row.id === id)?.row;
const withTitle = async (phone: Phone, title: string) =>
	(await choices(phone)).find(({ rows }) =>
		rows.some((r) => (r.mine ?? r.was)?.title === title),
	) as Choice;
/** Both phones and the vault hold the same rows, and every balance is what its legs say. */
async function agree(
	w: World,
	opened: Record<string, number>,
	...all: Phone[]
) {
	for (const phone of [...all, ...all]) await phone.sync();
	const fresh = await w.fresh();
	expect(await fresh.issues()).toEqual([]);
	for (const phone of all)
		expect(await phone.rows()).toEqual(await fresh.rows());
	for (const [stored, byLegs] of Object.values(await books(fresh, opened)))
		expect(stored).toBe(byLegs);
	return fresh;
}

const isOfTransfer = ({ table, row: r }: SealedRow) =>
	table === "Transfer" || (table === "AccountLeg" && r.transferId !== null);
/** A dinner somebody else paid, with this person's share. */
export function sharedCost(w: World) {
	return [
		wholeRow("SharedTransaction", {
			id: "dinner",
			description: "Dinner",
			amount: "20",
			currency: "ARS",
			date: "2026-12-20T12:00:00.000Z",
			splitMode: "EQUAL",
			paidByType: "user",
			paidById: "someone",
			createdByType: "user",
			createdById: "someone",
		}),
		wholeRow("SplitParticipant", {
			id: "my-share",
			transactionId: "dinner",
			participantType: "user",
			participantId: w.userId,
			shareAmount: "10",
			verificationStatus: "ACCEPTED",
		}),
	];
}

/**
 * A jar opened with 15, a taxi of 20 paid from it, and 120 moved in that the
 * budget counts, when `moves`. The server goes back to before the entries, and
 * the jar's record is damaged by then, under a key nobody has, so no phone puts
 * its copy back by itself: the entries are set aside, and A goes on with the jar
 * as it was with them. `empty` is a backup from before the jar.
 */
export async function jarWaits(w: World, { moves = false } = {}) {
	const [a] = await w.phones(1);
	const cash = recordId(p, w.keys, "AssetAccount", w.id.cash);
	const { row: account } = (await a.rows())[cash] as SealedRow;
	const counts = { ...account, countedUnits: "300" };
	await w.put({ [cash]: { table: "AssetAccount", row: counts } as never });
	await a.sync();
	const empty = await w.pulled();
	const { id } = await make(a, "accounts.create", {
		name: "Jar",
		balance: "15",
	});
	await a.sync();
	const backup = await w.pulled();
	const into = { from: w.id.cash, to: id, amount: "120", counted: "120" };
	if (moves) await make(a, "transfers.create", into);
	else
		await make(a, "expenses.create", {
			...spend(w, "Taxi", "20"),
			accountId: id,
		});
	await a.sync();
	const jar = recordId(p, w.keys, "AssetAccount", id);
	await w.restore(backup);
	await w.backend.damage(jar, { key: true });
	for (let n = 0; n < 2; n++) await a.sync();
	expect((await choices(a)).map(tablesOf)).toEqual([
		moves
			? ["AccountLeg", "AccountLeg", "Transfer"]
			: ["AccountLeg", "Expense"],
	]);
	return { a, id, jar, empty };
}
/** Somebody without a copy of a record lets go of it. */
export async function givenUpElsewhere(w: World, record: string) {
	const other = await w.fresh();
	await other.discard(record);
	for (let n = 0; n < 2; n++) await other.sync();
	return other;
}
/** What the jar holds once the entries are let go of, or kept after or before it, and the balances that are asked about, each with whether a budget is named. */
export async function decideOnJar(
	a: Phone,
	id: string,
	how: "without them" | "jar first" | "jar last",
) {
	const choiceWith = async (table: SetAsideRow["table"]) =>
		(await choices(a)).find((c) => tablesOf(c).includes(table));
	const keep = async (choice: Choice | undefined) => {
		if (choice) ok(await a.retry(choice.id));
		await a.sync();
	};
	const [entries, jar] = [
		await choiceWith("AccountLeg"),
		await choiceWith("AssetAccount"),
	];
	expect([!!entries, !!jar]).toEqual([true, true]);
	if (how === "without them") await a.discard(entries?.id as string);
	if (how === "jar last") await keep(entries);
	// Kept with the entries it is there already, and no choice of its own any more.
	await keep(how === "jar last" ? await choiceWith("AssetAccount") : jar);
	if (how === "jar first") await keep(entries);
	const { balance, countedUnits } = (await row(a, id)) ?? {};
	const asked = (await a.issues()).flatMap((i) =>
		i.kind === "check_balance" ? [[i.account.id, i.budget !== null]] : [],
	);
	return { balance, counted: countedUnits, asked };
}

export function restoreSuite(newWorld: NewWorld) {
	it("P19: a loss is listed also when the phones' clocks went back before the restore was noticed", async () => {
		for (const hours of [0, 24]) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const { expense } = await make(
				a,
				"expenses.create",
				spend(w, "Taxi", "100"),
			);
			await a.sync();
			await b.sync();
			const backup = await w.pulled();
			await make(a, "expenses.update", {
				...spend(w, "Taxi", "50"),
				id: expense.id,
			});
			await a.sync();
			await w.restore(backup);
			w.wait(-hours * 3_600_000);
			// The other phone never saw the edit it deletes.
			ok(await b.do("expenses.delete", { params: { id: expense.id } }));
			await b.sync();
			for (let n = 0; n < 2; n++) await a.sync();
			expect(await titles(a)).toEqual(["Lunch"]);
			const { rows } = await withTitle(a, "Taxi");
			expect(rows.find((r) => r.table === "Expense")).toMatchObject({
				change: "added",
				mine: { amount: "50" },
			});
		}
	});

	it("P19: after a server restore (410) every record the phone holds is present or listed", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		const cake = await make(a, "expenses.create", spend(w, "Cake", "30"));
		await a.sync();
		await make(a, "expenses.update", lunch(w, { title: "Dinner" }));
		await make(a, "transfers.create", {
			from: w.id.cash,
			to: w.id.bank,
			amount: "100",
		});
		ok(await a.do("categories.update", { id: w.id.red, name: "Rojo" }));
		await a.sync();
		await b.sync();
		const before = await a.rows();

		await w.restore(backup);
		expect(await a.sync()).toMatchObject({ status: "ok", issues: 4 });
		const listed = new Map(
			(await choices(a)).flatMap(({ rows }) => rows.map((r) => [r.record, r])),
		);
		const now = await a.rows();
		expect(now).toEqual(await (await w.fresh()).rows());
		for (const [id, { table, row: had }] of Object.entries(before)) {
			const lost = listed.get(id);
			if (lost) expect(lost.mine, table).toEqual(had);
			// A balance follows from its legs, which are listed.
			else if (table === "AssetAccount")
				expect(now[id]?.row.name).toBe(had.name);
			else expect(now[id]?.row, table).toEqual(had);
		}
		expect(listed.has(recordId(p, w.keys, "Expense", cake.expense.id))).toBe(
			true,
		);
		// Still so after a restart and a cleared cache: this is the only copy.
		await a.wipeCache();
		expect(await a.sync()).toMatchObject({ issues: 4 });

		// Kept, everything is as it was, on the other phone too.
		for (const { id } of await choices(a)) ok(await a.retry(id));
		expect(await a.sync()).toMatchObject({ status: "ok", sent: 4, issues: 0 });
		await b.sync();
		expect(await b.issues()).toEqual([]);
		const fresh = await agree(w, {}, a, b);
		expect(await titles(fresh)).toEqual(["Cake", "Dinner"]);
		expect(await balanceOf(fresh, w.id.cash)).toBe("870");
		expect(await balanceOf(fresh, w.id.bank)).toBe("1100");
		// An edit made on the category as the server had it is told that it moved.
		const red = now[recordId(p, w.keys, "Category", w.id.red)]?.row;
		expect(await row(fresh, w.id.red)).toMatchObject({
			name: "Rojo",
			version: Number(red?.version) + 1,
		});
	});

	it("a write after a restore, with no choice made, is booked on the balance the server has", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const backup = await w.pulled();
		await make(a, "transfers.create", {
			from: w.id.cash,
			to: w.id.bank,
			amount: "100",
		});
		await a.sync();
		await w.restore(backup);
		await a.sync();
		await make(a, "expenses.create", spend(w, "Tea", "5"));
		await a.sync();
		const fresh = await w.fresh();
		expect(await books(fresh)).toEqual({
			[w.id.cash]: [995, 995],
			[w.id.bank]: [1000, 1000],
		});
		// The transfer and its two legs are one choice, and no balance is in it.
		const [choice, ...rest] = await choices(a);
		expect(rest).toEqual([]);
		expect(tablesOf(choice as Choice)).toEqual([
			"AccountLeg",
			"AccountLeg",
			"Transfer",
		]);
		await a.discard(choice?.id as string);
		expect(await a.issues()).toEqual([]);
		await agree(w, {}, a);
		expect(await balanceOf(a, w.id.bank)).toBe("1000");
	});

	it("two phones that keep everything book it once, on the balance as it is now", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		await make(b, "expenses.create", spend(w, "Base", "1"));
		await b.sync();
		await a.sync();
		const backup = await w.pulled();
		await make(a, "expenses.create", spend(w, "Taxi", "100"));
		await a.sync();
		await b.sync();
		await make(b, "expenses.create", spend(w, "Tea", "10"));
		await b.sync();
		await w.restore(backup);
		// The first phone never saw the tea.
		await a.sync();
		for (const { id } of await choices(a)) ok(await a.retry(id));
		await make(a, "expenses.create", spend(w, "Beer", "3"));
		// The other one keeps the same before it hears of that.
		b.faults.writes = async () => {
			throw new Error("offline");
		};
		await b.sync();
		for (const { id } of await choices(b)) ok(await b.retry(id));
		// Shown at once, before anything is sent.
		expect(await balanceOf(b, w.id.cash)).toBe("889");
		b.faults.writes = undefined;
		await a.sync();
		await b.sync();
		const fresh = await agree(w, {}, a, b);
		expect(await titles(fresh)).toEqual([
			"Base",
			"Beer",
			"Lunch",
			"Taxi",
			"Tea",
		]);
		// 1000 - 1 - 100 - 10 - 3.
		expect(await balanceOf(fresh, w.id.cash)).toBe("886");
		expect([...(await a.issues()), ...(await b.issues())]).toEqual([]);
	});

	it("what one phone kept, or deleted again, the other is not asked about", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		const taxi = await make(a, "expenses.create", spend(w, "Taxi", "100"));
		await make(a, "expenses.create", spend(w, "Tea", "10"));
		await a.sync();
		await b.sync();
		await w.restore(backup);
		await a.sync();
		await b.sync();
		expect(await choices(b)).toHaveLength(2);
		for (const { id } of await choices(a)) ok(await a.retry(id));
		await a.sync();
		ok(await a.do("expenses.delete", { params: { id: taxi.expense.id } }));
		await a.sync();
		await b.sync();
		expect(await b.issues()).toEqual([]);
		await agree(w, {}, a, b);
		expect(await balanceOf(b, w.id.cash)).toBe("990");
	});

	it("an expense whose account and category are gone too brings them, and each of its account's is booked once", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const backup = await w.pulled();
		const account = await make(a, "accounts.create", {
			name: "Wallet",
			balance: "500",
		});
		const category = await make(a, "categories.create", { name: "Trips" });
		for (const [title, amount] of [
			["Taxi", "100"],
			["Tea", "50"],
		] as const)
			await make(a, "expenses.create", {
				...spend(w, title, amount),
				accountId: account.id,
				categoryId: category.id,
			});
		await a.sync();
		expect(await balanceOf(a, account.id)).toBe("350");
		await w.restore(backup);
		await a.sync();
		expect(await choices(a)).toHaveLength(4);
		const opened = { [account.id]: 500 };

		ok(await a.retry((await withTitle(a, "Taxi")).id));
		expect(await balanceOf(a, account.id)).toBe("400");
		await agree(w, opened, a);
		expect(await row(a, category.id)).toMatchObject({ name: "Trips" });
		// The account and the category are there now, so only the tea is left.
		expect((await choices(a)).map(tablesOf)).toEqual([
			["AccountLeg", "Expense"],
		]);
		ok(await a.retry((await withTitle(a, "Tea")).id));
		await agree(w, opened, a);
		expect(await balanceOf(a, account.id)).toBe("350");
	});

	it("a typed balance comes back as the difference it made, with the balance recorded that day", async () => {
		for (const type of ["CASH", "LIABILITY_LOAN"]) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const { id } = await make(a, "accounts.create", {
				name: "Loan",
				balance: "1000",
				type,
			});
			await a.sync();
			await b.sync();
			const backup = await w.pulled();
			ok(await a.do("accounts.updateBalance", { id, balance: "1200" }));
			await a.sync();
			await w.restore(backup);
			// Spent since: 30 less in hand, or 30 more owed.
			await b.sync();
			await make(b, "expenses.create", {
				...spend(w, "Tea", "30"),
				accountId: id,
			});
			await b.sync();
			await a.sync();
			const [choice] = await choices(a);
			expect(tablesOf(choice as Choice)).toEqual([
				"AccountLeg",
				"AssetSnapshot",
			]);
			ok(await a.retry(choice?.id as string));
			const fresh = await agree(w, {}, a, b);
			const now = type === "CASH" ? "1170" : "1230";
			expect(await balanceOf(fresh, id)).toBe(now);
			const recorded = Object.values(await fresh.rows()).find(
				(r) => r.table === "AssetSnapshot",
			)?.row;
			// The tea was bought after it was recorded, so it is not in it; its worth in USD follows.
			expect(recorded).toMatchObject({ balance: "1200", balanceInUSD: "120" });
		}
	});

	it("a kept edit goes on the row as it is now: its money whole, its other fields alone, and what it covered is told", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		await make(a, "expenses.update", lunch(w, { amount: "99" }));
		await a.sync();
		await w.restore(backup);
		await b.sync();
		await make(
			b,
			"expenses.update",
			lunch(w, { title: "Dinner", amount: "50", currency: "USD" }),
		);
		await b.sync();
		await a.sync();
		const [choice] = await choices(a);
		expect(choice?.rows).toMatchObject([
			{
				change: "edited",
				columns: ["amount", "currency"],
				was: { amount: "50" },
			},
		]);
		// Changed once more after it was listed: that is not what was shown.
		await make(
			b,
			"expenses.update",
			lunch(w, { title: "Dinner", amount: "70", currency: "USD" }),
		);
		await b.sync();
		await a.sync();
		ok(await a.retry(choice?.id as string));
		await a.sync();
		expect(await a.issues()).toMatchObject([
			{
				kind: "overwritten",
				clashes: [
					{ kept: "mine", mine: { amount: "99" }, theirs: { amount: "70" } },
				],
			},
		]);
		await agree(w, {}, a, b);
		// 99 in ARS as it was, never 99 USD; the title is the other phone's.
		expect(await row(b, w.id.lunch)).toMatchObject({
			title: "Dinner",
			amount: "99",
			currency: "ARS",
		});
	});

	it("a kept amount keeps the rate it was booked at, whatever the row's rate is by now", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const backup = await w.pulled();
		await make(a, "expenses.update", lunch(w, { amount: "99" }));
		await a.sync();
		await w.restore(backup);
		const record = recordId(p, w.keys, "Expense", w.id.lunch);
		const was = w.rows.find((r) => r.table === "Expense")?.row as object;
		const at = "2026-12-24T23:00:00.000Z";
		const other = { ...was, title: "Dinner", exchangeRate: "7" };
		await w.put({
			[record]: {
				table: "Expense",
				row: other,
				times: { row: at, title: at, exchangeRate: at },
			},
		});
		await a.sync();
		const [choice] = await choices(a);
		expect(choice?.rows).toMatchObject([{ columns: ["amount"] }]);
		ok(await a.retry(choice?.id as string));
		await a.sync();
		expect(await row(a, w.id.lunch)).toMatchObject({
			title: "Dinner",
			amount: "99",
			exchangeRate: "1",
		});
	});

	it("an edit the other phone wrote over since the restore is set aside, though the server's version is newer", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		await make(a, "expenses.update", lunch(w, { title: "Dinner" }));
		await a.sync();
		await w.restore(backup);
		await b.sync();
		for (const amount of ["20", "30", "40"]) {
			await make(b, "expenses.update", lunch(w, { amount }));
			await b.sync();
		}
		expect(await a.sync()).toMatchObject({ issues: 1 });
		const [choice] = await choices(a);
		expect(choice?.rows).toMatchObject([
			{ change: "edited", columns: ["title"], mine: { title: "Dinner" } },
		]);
		ok(await a.retry(choice?.id as string));
		await agree(w, {}, a, b);
		expect(await row(b, w.id.lunch)).toMatchObject({
			title: "Dinner",
			amount: "40",
		});
	});

	it("a deletion the server lost is listed: kept it deletes again, but never a row that was changed since", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const taxi = await make(a, "expenses.create", spend(w, "Taxi", "100"));
		await a.sync();
		await b.sync();
		const backup = await w.pulled();
		for (const id of [taxi.expense.id, w.id.lunch])
			ok(await a.do("expenses.delete", { params: { id } }));
		await a.sync();
		await w.restore(backup);
		await b.sync();
		await make(b, "expenses.update", lunch(w, { title: "Dinner" }));
		await b.sync();
		await a.sync();
		expect(await titles(a)).toEqual(["Dinner", "Taxi"]);
		const gone = await withTitle(a, "Taxi");
		expect(gone.rows.map((r) => r.change)).toEqual(["removed", "removed"]);
		ok(await a.retry(gone.id));
		await agree(w, {}, a, b);
		expect(await balanceOf(b, w.id.cash)).toBe("1000");
		// It was listed against the row as it was then; the other phone goes on.
		await make(b, "expenses.update", lunch(w, { title: "Supper" }));
		await b.sync();
		await a.sync();
		const [kept] = await choices(a);
		expect(await a.retry(kept?.id as string)).toMatchObject({
			error: { code: "changed_since" },
		});
		expect(await choices(a)).toHaveLength(1);
		await a.discard(kept?.id as string);
		await agree(w, {}, a, b);
		expect(await titles(a)).toEqual(["Supper"]);
	});

	it("a lost deletion of a leg that goes back over a damaged record asks for the balance it leaves", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const { expense } = await make(
			a,
			"expenses.create",
			spend(w, "Taxi", "100"),
		);
		await a.sync();
		const backup = await w.pulled();
		const [leg] = Object.entries(await a.rows()).find(
			([, r]) => r.table === "AccountLeg",
		) as [string, SealedRow];
		ok(await a.do("expenses.delete", { params: { id: expense.id } }));
		await a.sync();
		await w.restore(backup);
		await w.backend.damage(leg);
		for (let n = 0; n < 2; n++) await a.sync();
		for (const phone of [a, await w.fresh()]) {
			// The server's 900 has the leg in it, and the leg is gone.
			expect(await books(phone)).toMatchObject({ [w.id.cash]: [900, 1000] });
			expect(
				(await phone.issues()).filter((i) => i.kind === "check_balance"),
			).toMatchObject([{ account: { id: w.id.cash } }]);
		}
	});

	it("a lost deletion stays listed while nobody here can read the row it is about, or somebody gave that up", async () => {
		for (const isGivenUp of [false, true]) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const backup = await w.pulled();
			ok(await a.do("expenses.delete", { params: { id: w.id.lunch } }));
			await a.sync();
			await w.restore(backup);
			await a.sync();
			await b.sync();
			const removed = async () =>
				(await choices(a)).flatMap(({ rows }) => rows.map((r) => r.change));
			expect(await removed()).toEqual(["removed"]);
			const record = recordId(p, w.keys, "Expense", w.id.lunch);
			await w.backend.damage(record);
			await a.wipeCache();
			if (isGivenUp) {
				const c = await w.fresh();
				await c.discard(record);
				await c.sync();
			}
			for (let n = 0; n < 2; n++) await a.sync();
			expect(await removed()).toEqual(["removed"]);
			// Nor is it done by keeping it now.
			const [unread] = await choices(a);
			expect(await a.retry(unread?.id as string)).toEqual({
				ok: false,
				error: { code: "record_unreadable", status: 409 },
			});
			await a.sync();
			expect(await removed()).toEqual(["removed"]);
			for (const phone of [b, a, b, a]) await phone.sync();
			expect(await titles(a)).toEqual(["Lunch"]);
			const [choice] = await choices(a);
			ok(await a.retry(choice?.id as string));
			const fresh = await agree(w, {}, a, b);
			expect(await titles(fresh)).toEqual([]);
		}
	});

	it("a lost deletion is not forgotten when its row was given up before the phone heard of the restore, and another phone brings the row back (seed 10202865)", async () => {
		// Given up under the number the deletion had, or under a higher one, or
		// only after the phone saw the damage and could not send its copy.
		for (const how of ["same", "higher", "later"] as const) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const { expense } = await make(
				a,
				"expenses.create",
				spend(w, "Taxi", "100"),
			);
			await a.sync();
			await b.sync();
			const backup = await w.pulled();
			ok(await a.do("expenses.delete", { params: { id: expense.id } }));
			await a.sync();
			await w.restore(backup);
			await b.sync();
			const record = recordId(p, w.keys, "Expense", expense.id);
			const raised = how === "higher" || undefined;
			await w.backend.damage(record, { raised });
			if (how === "later") {
				a.faults.writes = async () => {
					throw new Error("offline");
				};
				await a.sync();
				a.faults.writes = undefined;
			}
			const c = await w.fresh();
			await c.discard(record);
			await c.sync();
			for (const phone of [a, b, a]) await phone.sync();
			expect(await titles(b), how).toContain("Taxi");
			// The leg is part of it: it came back with its money, and goes with it.
			const removed = (await choices(a)).flatMap(({ rows }) => rows);
			expect(
				removed.map((r) => `${r.change} ${r.table}`),
				how,
			).toEqual(["removed Expense"]);
			// By hand 1000 less 100, and nobody but the person can vouch for it.
			expect(await balanceOf(a, w.id.cash), how).toBe("900");
			// The person still wants it gone.
			for (const { id } of await choices(a)) ok(await a.retry(id));
			await a.sync();
			expect(await balanceOf(a, w.id.cash)).toBe("1000");
			expect(await sayRight(a), how).toEqual([w.id.cash]);
			const fresh = await agree(w, {}, a, b);
			expect(await titles(fresh)).toEqual(["Lunch"]);
			expect(await balanceOf(fresh, w.id.cash)).toBe("1000");
		}
	});

	it("a row the person said stays is not taken by another phone's old deletion after a second restore", async () => {
		// The old deletion goes over a record that was given up, or that is only damaged.
		for (const isGivenUp of [true, false]) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const { expense } = await make(
				a,
				"expenses.create",
				spend(w, "Taxi", "100"),
			);
			await a.sync();
			await b.sync();
			const backup = await w.pulled();
			ok(await a.do("expenses.delete", { params: { id: expense.id } }));
			await a.sync();
			await b.sync();
			await w.restore(backup);
			await b.sync();
			const [removed] = await choices(b);
			expect(removed?.rows.map((r) => r.change)).toContain("removed");
			await b.discard(removed?.id as string);
			await b.sync();
			expect(await titles(b)).toContain("Taxi");
			const record = recordId(p, w.keys, "Expense", expense.id);
			await w.restore(backup);
			await w.backend.damage(record);
			b.faults.writes = async () => {
				throw new Error("offline");
			};
			await b.sync();
			b.faults.writes = undefined;
			if (isGivenUp) {
				const c = await w.fresh();
				await c.discard(record);
				await c.sync();
			}
			for (const phone of [a, b]) await phone.sync();
			const lost = (await choices(b)).find(({ rows }) =>
				rows.some((r) => r.mine?.title === "Taxi"),
			);
			expect(
				lost?.rows.map((r) => `${r.change} ${r.table}`),
				String(isGivenUp),
			).toEqual(["added Expense", "added AccountLeg"]);
			ok(await b.retry(lost?.id as string));
			await b.sync();
			await a.sync();
			// The other person's word is still open, and not done by itself.
			for (const { id } of await choices(a)) await a.discard(id);
			expect(await balanceOf(a, w.id.cash)).toBe("900");
			expect(await sayRight(a)).toEqual([w.id.cash]);
			const fresh = await agree(w, {}, a, b);
			expect(await titles(fresh)).toEqual(["Lunch", "Taxi"]);
			expect(await balanceOf(fresh, w.id.cash)).toBe("900");
		}
	});

	it("a leg that goes over a damaged record with its deleted expense is no old deletion, and nobody is asked about it", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const { expense } = await make(
			a,
			"expenses.create",
			spend(w, "Taxi", "100"),
		);
		await a.sync();
		await b.sync();
		const [leg] = Object.entries(await a.rows()).find(
			([, r]) => r.table === "AccountLeg",
		) as [string, SealedRow];
		await w.restore(await w.pulled());
		await w.backend.damage(leg);
		// It never had the leg, and deletes the expense.
		const c = await w.fresh();
		ok(await c.do("expenses.delete", { params: { id: expense.id } }));
		await c.sync();
		await a.sync();
		await b.sync();
		expect(await titles(b)).toEqual(["Lunch"]);
		expect(await choices(b)).toEqual([]);
		expect((await b.issues()).map((i) => i.kind)).toEqual(["check_balance"]);
	});

	it("a lost deletion that was kept is listed again when nobody can read its row by the time it is sent", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		ok(await a.do("expenses.delete", { params: { id: w.id.lunch } }));
		await a.sync();
		await w.restore(backup);
		await a.sync();
		await b.sync();
		const [choice] = await choices(a);
		ok(await a.retry(choice?.id as string));
		expect(await choices(a)).toEqual([]);
		await w.backend.damage(recordId(p, w.keys, "Expense", w.id.lunch));
		await a.wipeCache();
		for (let n = 0; n < 2; n++) await a.sync();
		expect((await choices(a)).map(({ id }) => id)).toEqual([choice?.id]);
		for (const phone of [b, a, b, a]) await phone.sync();
		expect(await titles(a)).toEqual(["Lunch"]);
		ok(await a.retry(choice?.id as string));
		expect(await titles(await agree(w, {}, a, b))).toEqual([]);
	});

	it("a lost edit of a row nobody here can read is refused as that, and not as one that is gone", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const backup = await w.pulled();
		await make(a, "expenses.update", lunch(w, { title: "Dinner" }));
		await a.sync();
		await w.restore(backup);
		await a.sync();
		await w.backend.damage(recordId(p, w.keys, "Expense", w.id.lunch));
		await a.wipeCache();
		for (let n = 0; n < 2; n++) await a.sync();
		const [choice] = await choices(a);
		expect(await a.retry(choice?.id as string)).toMatchObject({
			error: { code: "record_unreadable" },
		});
		expect(await choices(a)).toHaveLength(1);
	});

	it("the undo of a kept choice whose rows nobody here can read is refused, and works once they are back", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		const { expense } = await make(
			a,
			"expenses.create",
			spend(w, "Taxi", "100"),
		);
		await a.sync();
		await w.restore(backup);
		await a.sync();
		await b.sync();
		const [choice] = await choices(a);
		const { undo } = ok<{ undo: string }>(await a.retry(choice?.id as string));
		await a.sync();
		await b.sync();
		const legs = Object.entries(await a.rows()).flatMap(([record, r]) =>
			r.row.expenseId === expense.id ? [record] : [],
		);
		const taxi = recordId(p, w.keys, "Expense", expense.id);
		for (const record of [taxi, ...legs]) await w.backend.damage(record);
		await a.wipeCache();
		for (let n = 0; n < 2; n++) await a.sync();
		const takeBack = () => a.do("sync.undo", { token: undo });
		expect(await takeBack()).toEqual({
			ok: false,
			error: { code: "record_unreadable", status: 409 },
		});
		expect(await choices(a)).toEqual([]);
		for (const phone of [b, a, b, a]) await phone.sync();
		expect(await titles(a)).toEqual(["Lunch", "Taxi"]);
		ok(await takeBack());
		await a.sync();
		expect(await titles(await w.fresh())).toEqual(["Lunch"]);
		expect(await choices(a)).toHaveLength(1);
	});

	it("the undo of a Keep that had nothing left to do by the time it is sent lists the choice again", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		// The same figure typed again only records the balance of the day.
		const typed = { id: w.id.cash, balance: "1000" };
		await make(b, "accounts.updateBalance", typed);
		await make(a, "accounts.updateBalance", typed);
		await a.sync();
		await w.restore(backup);
		await b.sync();
		await a.sync();
		const [choice] = await choices(a);
		expect(tablesOf(choice as Choice)).toEqual(["AssetSnapshot"]);
		const { undo } = ok<{ undo: string }>(await a.retry(choice?.id as string));
		ok(await a.do("sync.undo", { token: undo }));
		// Meanwhile the day gets a newer one, so the kept one does not go in.
		await make(b, "accounts.updateBalance", typed);
		await b.sync();
		await a.sync();
		expect(await a.issues()).toMatchObject([
			{ kind: "set_aside", rows: choice?.rows },
		]);
	});

	it("the undo of a Keep whose rows a second restore took lists the whole choice again, with the recorded balance the Keep had no use for (seed 10000201)", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		await make(a, "accounts.updateBalance", { id: w.id.cash, balance: "1285" });
		await a.sync();
		await w.restore(backup);
		// The day gets a newer one, so the kept one does not go in.
		const same = { id: w.id.cash, balance: "1000" };
		await make(b, "accounts.updateBalance", same);
		await b.sync();
		await a.sync();
		const [choice] = await choices(a);
		expect(tablesOf(choice as Choice).sort()).toEqual([
			"AccountLeg",
			"AssetSnapshot",
		]);
		const { undo } = ok<{ undo: string }>(await a.retry(choice?.id as string));
		await a.sync();
		ok(await a.do("sync.undo", { token: undo }));
		await w.restore(backup);
		await a.sync();
		const again = (await choices(a)).find((c) => c.rows.length === 2);
		expect(again?.rows).toEqual(choice?.rows);
		expect((await a.issues()).filter((i) => i.kind === "refused")).toEqual([]);
		// All of it kept, the day says 1285 as it did, and the leg is booked once.
		ok(await a.retry(again?.id as string));
		for (const { id } of await choices(a)) ok(await a.retry(id));
		await a.sync();
		expect(await a.issues()).toEqual([]);
		const rows = Object.values(await (await w.fresh()).rows());
		const cash = rows.flatMap(({ table, row }) =>
			table === "AssetSnapshot" ||
			(table === "AssetAccount" && row.id === w.id.cash)
				? [`${table} ${row.balance}`]
				: [],
		);
		expect(cash.sort()).toEqual(["AssetAccount 1285", "AssetSnapshot 1285"]);
	});

	it("the undo of a kept edit that a second restore took is no refusal, and the edit can still be kept", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		await make(a, "expenses.update", lunch(w, { title: "Dinner" }));
		await a.sync();
		await w.restore(backup);
		await a.sync();
		const { undo } = ok<{ undo: string }>(
			await a.retry((await choices(a))[0]?.id as string),
		);
		await a.sync();
		ok(await a.do("sync.undo", { token: undo }));
		await w.restore(backup);
		await a.sync();
		expect(new Set((await a.issues()).map((i) => i.kind))).toEqual(
			new Set(["set_aside"]),
		);
		expect(await titles(a)).toEqual(["Lunch"]);
		ok(await a.retry((await choices(a))[0]?.id as string));
		expect(await titles(await agree(w, {}, a, b))).toEqual(["Dinner"]);
		expect(await a.issues()).toEqual([]);
	});

	it("the undo of a Keep is refused when another phone took a part of it, and what is left stays", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		const { expense } = await make(
			a,
			"expenses.create",
			spend(w, "Taxi", "100"),
		);
		await a.sync();
		await w.restore(backup);
		await a.sync();
		const { undo } = ok<{ undo: string }>(
			await a.retry((await choices(a))[0]?.id as string),
		);
		await a.sync();
		await b.sync();
		ok(await a.do("sync.undo", { token: undo }));
		// With the account goes the leg, and the expense stays.
		ok(await b.do("accounts.delete", { id: w.id.cash }));
		await b.sync();
		await a.sync();
		expect(await a.issues()).toMatchObject([
			{ kind: "refused", error: { code: "changed_since" } },
		]);
		expect(await row(a, expense.id)).toMatchObject({ title: "Taxi" });
	});

	it("a choice that is kept between a crash and the next look is not listed again while it waits", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const backup = await w.pulled();
		await make(a, "expenses.create", spend(w, "Taxi", "100"));
		await a.sync();
		await w.restore(backup);
		// It dies with the choice set aside and nothing of the server's taken in.
		a.faults.nap = async () => {
			if ((await a.actions.entries("aside:")).length === 0) return;
			a.faults.nap = undefined;
			a.faults.crashIn = 0;
		};
		await expect(a.sync()).rejects.toThrow(Crash);
		await a.restart();
		ok(await a.retry((await choices(a))[0]?.id as string));
		a.faults.writes = async () => {
			throw new Error("offline");
		};
		await a.sync();
		expect(await a.issues()).toEqual([]);
		a.faults.writes = undefined;
		expect(await titles(await agree(w, {}, a))).toEqual(["Lunch", "Taxi"]);
	});

	it("of two choices whose Keep had nothing to do, the undo of one lists that one again", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		// The same figure typed again only records the balance of the day.
		const type = async (phone: Phone) => {
			for (const id of [w.id.cash, w.id.bank])
				await make(phone, "accounts.updateBalance", { id, balance: "1000" });
		};
		await type(a);
		await a.sync();
		await w.restore(backup);
		// The day has newer ones by now.
		await type(b);
		await b.sync();
		await a.sync();
		const [first, second] = await choices(a);
		ok(await a.retry(first?.id as string));
		const { undo } = ok<{ undo: string }>(await a.retry(second?.id as string));
		ok(await a.do("sync.undo", { token: undo }));
		await a.sync();
		expect(await a.issues()).toMatchObject([
			{ kind: "set_aside", rows: second?.rows },
		]);
	});

	it("a budget that was given up and kept again cannot be taken out with the envelopes it did not bring", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const backup = await w.pulled();
		await w.restore(backup);
		const book = recordId(p, w.keys, "BudgetBook", w.id.book);
		await w.backend.damage(book);
		const other = await w.fresh();
		await other.discard(book);
		await other.sync();
		await a.sync();
		const [choice] = await choices(a);
		expect(tablesOf(choice as Choice)).toEqual(["BudgetBook"]);
		const { undo } = ok<{ undo: string }>(await a.retry(choice?.id as string));
		await a.sync();
		expect(await a.do("sync.undo", { token: undo })).toMatchObject({
			error: { code: "still_used" },
		});
		await a.sync();
		const rows = Object.values(await (await w.fresh()).rows());
		const count = (table: string) =>
			rows.filter((r) => r.table === table).length;
		expect(["BudgetBook", "Envelope", "BudgetMovement"].map(count)).toEqual([
			1, 2, 1,
		]);
	});

	it("a kept deletion of a budget never takes an envelope another phone added since, whenever that comes in", async () => {
		for (const when of ["never", "before the tap", "after the tap"]) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const backup = await w.pulled();
			ok(await a.do("budget.remove", { id: w.id.book }));
			await a.sync();
			await w.restore(backup);
			await b.sync();
			await a.sync();
			// Made before the tap either way: one made after it is refused as newer.
			const made =
				when === "never"
					? undefined
					: await make(b, "budget.addEnvelope", {
							bookId: w.id.book,
							amount: "500",
						});
			if (when === "before the tap") await b.sync();
			await a.sync();
			const [choice] = await choices(a);
			expect(tablesOf(choice as Choice), when).toEqual([
				"BudgetBook",
				"BudgetMovement",
				"Envelope",
				"Envelope",
			]);
			const kept = await a.retry(choice?.id as string);
			if (when === "before the tap")
				expect(kept).toMatchObject({ error: { code: "changed_since" } });
			else ok(kept);
			await b.sync();
			await a.sync();
			const fresh = await w.fresh();
			const rows = Object.values(await fresh.rows());
			const ofBudget = rows.filter(
				({ table }) => table === "Envelope" || table.startsWith("Budget"),
			);
			if (made) {
				// The whole choice stays, to be decided again.
				expect((await choices(a)).map((c) => c.rows)).toEqual([choice?.rows]);
				expect(ofBudget, when).toHaveLength(6);
				expect(await fresh.read("budget.held", { id: made.id })).toBe(500);
			} else {
				expect(await a.issues()).toEqual([]);
				expect(ofBudget, when).toEqual([]);
			}
		}
	});

	it("a choice kept offline that the newer rows refuse is listed again", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		ok(await a.do("expenses.delete", { params: { id: w.id.lunch } }));
		await a.sync();
		await w.restore(backup);
		await a.sync();
		const [choice] = await choices(a);
		ok(await a.retry(choice?.id as string));
		expect(await a.issues()).toEqual([]);
		await b.sync();
		await make(b, "expenses.update", lunch(w, { title: "Dinner" }));
		await b.sync();
		expect(await a.sync()).toMatchObject({ sent: 0, issues: 1 });
		expect((await choices(a)).map((c) => c.id)).toEqual([choice?.id]);
		expect(await titles(a)).toEqual(["Dinner"]);
	});

	it("another phone's head never vouches for an upload the restore erased", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		await make(a, "expenses.create", spend(w, "Taxi", "100"));
		a.faults.writes = async (batch) => {
			a.faults.writes = undefined;
			await w.vault.writes(batch);
			throw new Error("the connection dropped");
		};
		await a.sync();
		// The other phone sees it stored; then the server is restored to before it.
		await b.sync();
		await w.restore(backup);
		ok(await b.do("categories.update", { id: w.id.red, name: "Rojo" }));
		await b.sync();
		expect(await a.sync()).toMatchObject({ status: "ok", sent: 1, issues: 0 });
		expect(await titles(await w.fresh())).toEqual(["Lunch", "Taxi"]);
		await b.sync();
		expect(await b.issues()).toEqual([]);
		await agree(w, {}, a, b);
		expect(await balanceOf(b, w.id.cash)).toBe("900");
	});

	it("a write another phone kept after a restore is stored once, and its own phone neither books it again nor lists it", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		const taxi = await make(a, "expenses.create", spend(w, "Taxi", "100"));
		await make(a, "transfers.create", {
			from: w.id.cash,
			to: w.id.bank,
			amount: "10",
		});
		a.faults.writes = async (batch) => {
			a.faults.writes = undefined;
			await w.vault.writes(batch);
			throw new Error("the connection dropped");
		};
		await a.sync();
		await b.sync();
		await w.restore(backup);
		await b.sync();
		for (const { id } of await choices(b)) ok(await b.retry(id));
		await b.sync();
		expect(await a.sync()).toMatchObject({ status: "ok", issues: 0 });
		const fresh = await agree(w, {}, a, b);
		expect(await balanceOf(fresh, w.id.cash)).toBe("890");
		// It is the phone's own still: an undo takes it back.
		ok(await a.do("expenses.undo", { token: taxi.undo }));
		await agree(w, {}, a, b);
		expect(await balanceOf(b, w.id.cash)).toBe("990");
	});

	it("an undo of what the restore took has nothing left to do, and is not listed as refused", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		const taxi = await make(a, "expenses.create", spend(w, "Taxi", "100"));
		await a.sync();
		ok(await a.do("expenses.undo", { token: taxi.undo }));
		await w.restore(backup);
		expect(await a.sync()).toMatchObject({ status: "ok", issues: 1 });
		const [choice] = await choices(a);
		await a.discard(choice?.id as string);
		await agree(w, {}, a, b);
		expect(await a.issues()).toEqual([]);
		expect(await titles(a)).toEqual(["Lunch"]);
	});

	it("a crash at any step after a restore loses nothing and lists nothing twice", async () => {
		for (let crashIn = 0; ; crashIn++) {
			const w = await newWorld();
			const [a] = await w.phones(1);
			const backup = await w.pulled();
			await make(a, "expenses.create", spend(w, "Taxi", "100"));
			await a.sync();
			await make(a, "expenses.create", spend(w, "Tea", "10"));
			await w.restore(backup);
			a.faults.crashIn = crashIn;
			const dies = async (work: () => Promise<unknown>) => {
				try {
					await work();
				} catch (error) {
					if (!(error instanceof Crash)) throw error;
					await a.restart();
					await work();
				}
			};
			await dies(async () => {
				await a.sync();
				for (const { id } of await choices(a)) ok(await a.retry(id));
				await a.sync();
			});
			const unused = a.faults.crashIn !== undefined;
			a.faults.crashIn = undefined;
			// It may have died as the last thing it did.
			await a.restart();
			await a.sync();
			expect(await a.issues(), `step ${crashIn}`).toEqual([]);
			const fresh = await agree(w, {}, a);
			expect(await titles(fresh)).toEqual(["Lunch", "Taxi", "Tea"]);
			expect(await balanceOf(fresh, w.id.cash)).toBe("890");
			if (unused) break;
		}
	}, 120_000);

	it("the same loss, met again after it was kept once, is listed again", async () => {
		const writes: Record<string, (w: World) => [string, object]> = {
			transfer: (w) => [
				"transfers.create",
				{ from: w.id.cash, to: w.id.bank, amount: "6" },
			],
			expense: (w) => ["expenses.create", spend(w, "Taxi", "100")],
			edit: (w) => ["expenses.update", lunch(w, { title: "Dinner" })],
			delete: (w) => ["expenses.delete", { params: { id: w.id.lunch } }],
		};
		for (const [name, write] of Object.entries(writes)) {
			const w = await newWorld();
			const [a] = await w.phones(1);
			const older = await w.pulled();
			await make(a, ...write(w));
			await a.sync();
			const newer = await w.pulled();
			const had = await a.rows();
			// The order of what a phone holds is another one once it was started again.
			await a.restart();

			await w.restore(older);
			await a.sync();
			const [first] = await choices(a);
			const kept = ok<{ undo: string }>(await a.retry(first?.id as string));
			await a.sync();
			const back = { ...w.action("x", kept), route: ["sync", "undo"] };
			ok(await a.store.write({ ...back, input: { token: kept.undo } }));
			await a.sync();
			// The person has not decided, and the newer backup has it all.
			await w.restore(newer);
			await a.sync();
			expect(await a.rows(), name).toEqual(had);
			// Then the older one again.
			await w.restore(older);
			await a.sync();

			const again = await choices(a);
			expect(again.map(tablesOf), name).toEqual([tablesOf(first as Choice)]);
			// And it can be kept: not answered by what keeping the first one came to.
			ok(await a.retry(again[0]?.id as string));
			const fresh = await agree(w, {}, a);
			expect(Object.keys(await fresh.rows()), name).toEqual(Object.keys(had));
		}
	});

	it("a loss found again after a crash and a new start is listed once", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const backup = await w.pulled();
		// So many rows that no two orders of them are the same by chance.
		await make(a, "imports.confirm", { count: 9, first: "Tea" });
		await a.sync();
		await w.restore(backup);
		const asides = () => a.actions.entries("aside:");
		// Set aside, and not a step further.
		a.faults.nap = async () => {
			if ((await asides()).length === 0) return;
			a.faults.nap = undefined;
			a.faults.crashIn = 0;
		};
		await expect(a.sync()).rejects.toThrow(Crash);
		await a.restart();
		expect(await asides()).toHaveLength(1);
		await a.sync();
		expect((await choices(a)).map(({ rows }) => rows.length)).toEqual([9]);
	});

	it("a delete that was taken back does not run again after a crash and a restore (seed 9600031)", async () => {
		for (const isDuring of [true, false])
			for (let crashIn = 0; ; crashIn++) {
				const w = await newWorld();
				const [a] = await w.phones(1);
				const backup = await w.pulled();
				const { expense } = await make(
					a,
					"expenses.create",
					spend(w, "Taxi", "100"),
				);
				await a.sync();
				// Several actions in one upload: each is settled by a write of its own.
				await make(a, "expenses.create", spend(w, "Tea", "10"));
				const { undo } = await make(a, "expenses.delete", {
					params: { id: expense.id },
				});
				a.faults.crashIn = crashIn;
				await a.sync().catch((error) => {
					if (!(error instanceof Crash)) throw error;
				});
				const unused = a.faults.crashIn !== undefined;
				a.faults.crashIn = undefined;
				await a.restart();
				await w.restore(backup);
				const back = w.action("expenses.undo", { token: undo });
				const syncing = isDuring ? a.sync() : undefined;
				ok(await a.store.write(back));
				await syncing;
				for (let n = 0; n < 3; n++) await a.sync();
				const step = `step ${crashIn}, ${isDuring}`;
				// Each is there or listed, and nothing twice.
				const listed = (await choices(a)).flatMap(({ rows }) =>
					rows.flatMap((r) => (r.table === "Expense" ? [r.mine?.title] : [])),
				);
				const all = [...(await titles(a)), ...listed].sort();
				expect(new Set(all), step).toEqual(new Set(["Lunch", "Taxi", "Tea"]));
				const [stored, byLegs] = (await books(a))[w.id.cash] ?? [];
				expect(stored, step).toBe(byLegs);
				if (unused) break;
			}
	}, 120_000);

	it("an expense that was edited since is one choice with its leg, and a lost account goes again with what was in it", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		const taxi = await make(a, "expenses.create", spend(w, "Taxi", "100"));
		await make(a, "expenses.update", {
			...lunch(w, { title: "Cab", amount: "100", date: "2026-12-24" }),
			id: taxi.expense.id,
		});
		await a.sync();
		const spent = await w.pulled();
		await w.restore(backup);
		await a.sync();
		expect((await choices(a)).map(tablesOf)).toEqual([
			["AccountLeg", "Expense"],
		]);
		await w.restore(spent);
		await a.sync();
		expect(await a.issues()).toEqual([]);

		await b.sync();
		ok(await b.do("accounts.delete", { id: w.id.cash }));
		await b.sync();
		await w.restore(spent);
		await b.sync();
		const [gone, ...rest] = await choices(b);
		expect(rest).toEqual([]);
		// Its leg is taken out first, which moves the balance: nobody's doing.
		ok(await b.retry(gone?.id as string));
		await agree(w, {}, b, a);
		expect(Object.keys(await books(a))).toEqual([w.id.bank]);
	});

	it("an account deleted here is not deleted again once somebody spent from it", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		ok(await a.do("accounts.delete", { id: w.id.cash }));
		await a.sync();
		await w.restore(backup);
		await b.sync();
		await make(b, "expenses.create", spend(w, "Tea", "5"));
		await b.sync();
		await a.sync();
		const [choice] = await choices(a);
		expect(await a.retry(choice?.id as string)).toMatchObject({
			error: { code: "changed_since" },
		});
		expect(await balanceOf(a, w.id.cash)).toBe("995");
	});

	it("half a first pull after a cleared cache offers nothing to keep, and takes no older vault by itself", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const backup = await w.pulled();
		await make(a, "expenses.update", lunch(w, { title: "Dinner" }));
		await a.sync();
		const record = recordId(p, w.keys, "Expense", w.id.lunch);
		const dinner = (await w.pulled()).filter((r) => r.id === record);
		let calls = 0;
		a.faults.changes = async (q) => {
			if (++calls > 1) throw new Error("offline");
			const page = await w.vault.changes(q);
			return { ...page, records: dinner, hasMore: true };
		};
		await a.wipeCache();
		expect(await a.sync()).toMatchObject({ status: "offline" });
		a.faults.changes = undefined;
		await w.restore(backup);
		for (let n = 0; n < 2; n++) {
			expect(await a.sync()).toMatchObject({ status: "syncing" });
			expect((await a.issues()).map((i) => i.kind)).toEqual(["older"]);
		}
	});

	it("a first pull that has not met the head is not whole, so half an expense is never offered after a restore", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const backup = await w.pulled();
		const taxi = await make(a, "expenses.create", spend(w, "Taxi", "100"));
		await a.sync();
		const record = recordId(p, w.keys, "Expense", taxi.expense.id);
		const half = (await w.pulled()).filter((r) => r.id === record);
		let calls = 0;
		a.faults.changes = async (q) => {
			if (++calls === 2) throw new Error("offline");
			const page = await w.vault.changes(q);
			// The leg and the head are held back, and nothing else comes.
			return {
				...page,
				records: calls === 1 ? half : [],
				hasMore: calls === 1,
			};
		};
		await a.wipeCache();
		expect(await a.sync()).toMatchObject({ status: "offline" });
		expect(await a.sync()).toMatchObject({ status: "syncing", issues: 0 });
		a.faults.changes = undefined;
		await w.restore(backup);
		await a.sync();
		expect((await a.issues()).map((i) => i.kind)).toEqual(["older"]);
		await a.discard(headId(p, w.keys));
		expect(await a.sync()).toMatchObject({ status: "ok", issues: 0 });
		await agree(w, {}, a);
	});

	it("a first pull cut off before and after a restore keeps nothing of the older one, and accuses nobody", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const backup = await w.pulled();
		const taxi = await make(a, "expenses.create", spend(w, "Taxi", "100"));
		await a.sync();
		const record = recordId(p, w.keys, "Expense", taxi.expense.id);
		const lost = (await w.pulled()).filter((r) => r.id === record);
		/** Goes on until a call has this many answers behind it. */
		const cutAfter = (pages: number, first?: typeof lost) => {
			let calls = 0;
			a.faults.changes = async (q) => {
				const page = await w.vault.changes(q);
				if (++calls > pages) throw new Error("offline");
				return first ? { ...page, records: first } : page;
			};
		};
		cutAfter(1, lost);
		await a.wipeCache();
		expect(await a.sync()).toMatchObject({ status: "offline" });
		// The head comes first, older than the one this phone remembers.
		const head = headId(p, w.keys);
		await w.restore([
			...backup.filter((r) => r.id === head),
			...backup.filter((r) => r.id !== head),
		]);
		w.backend.pageSize = 3;
		cutAfter(2);
		expect(await a.sync()).toMatchObject({ status: "offline", issues: 1 });
		// Another phone goes on, past that one, before the pull does.
		const b = await w.fresh();
		for (const name of ["Rojo", "Azul", "Verde"]) {
			ok(await b.do("categories.update", { id: w.id.red, name }));
			await b.sync();
		}
		a.faults.changes = undefined;
		expect(await a.sync()).toMatchObject({ status: "ok", issues: 0 });
		expect(await a.rows()).toEqual(await (await w.fresh()).rows());
	});

	it("a cleared phone shows no older vault until the person takes it, and then counts from there", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const backup = await w.pulled();
		await make(a, "expenses.create", spend(w, "Taxi", "100"));
		await a.sync();
		await w.restore(backup);
		await a.wipeCache();
		expect(await a.sync()).toMatchObject({ status: "syncing", issues: 1 });
		const head = headId(p, w.keys);
		expect(await a.issues()).toEqual([
			{ id: head, kind: "older", isHead: true, discarding: "takes_servers" },
		]);
		await a.discard(head);
		expect(await a.sync()).toMatchObject({ status: "ok", issues: 0 });
		await make(a, "expenses.create", spend(w, "Tea", "5"));
		expect(await a.sync()).toMatchObject({ sent: 1, issues: 0 });
		await agree(w, {}, a);
	});

	it("what is set aside counts as unsent until it is decided", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const backup = await w.pulled();
		await make(a, "expenses.create", spend(w, "Taxi", "100"));
		await a.sync();
		expect(await countUnsent(a.actions)).toBe(0);
		await w.restore(backup);
		await a.sync();
		expect(await countUnsent(a.actions)).toBe(1);
		const [choice] = await choices(a);
		await a.discard(choice?.id as string);
		expect(await countUnsent(a.actions)).toBe(0);
	});

	it("units the budget counts already follow a transfer that is kept, and come back with one that is deleted again", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const counted = async (phone: Phone, id: string) =>
			(await row(phone, id))?.countedUnits;
		// Income in cash that the budget counts: 300 of what is there.
		const leg = recordId(p, w.keys, "AccountLeg", "income");
		await w.put({
			[leg]: {
				table: "AccountLeg",
				row: {
					id: "income",
					userId: w.userId,
					accountId: w.id.cash,
					currency: "ARS",
					amount: "0",
					homeAmount: null,
					homeCurrency: null,
					date: "2026-12-01T00:00:00.000Z",
					source: "INCOME",
					transferId: null,
					expenseId: null,
					countedUnits: "300",
					createdAt: "2026-12-01T00:00:00.000Z",
				},
			},
			[recordId(p, w.keys, "AssetAccount", w.id.cash)]: {
				table: "AssetAccount",
				row: {
					...(w.rows.find((r) => r.row.id === w.id.cash)?.row as object),
					countedUnits: "300",
				},
			},
		});
		await a.sync();
		const backup = await w.pulled();
		await make(a, "transfers.create", {
			from: w.id.cash,
			to: w.id.bank,
			amount: "200",
			counted: "120",
		});
		await a.sync();
		expect(await counted(a, w.id.cash)).toBe("180");
		await w.restore(backup);
		await a.sync();
		expect(await counted(a, w.id.cash)).toBe("300");
		const [choice] = await choices(a);
		ok(await a.retry(choice?.id as string));
		await a.sync();
		expect(await counted(a, w.id.cash)).toBe("180");
		expect(await counted(a, w.id.bank)).toBe("120");
		// The other way: undone elsewhere, brought back by a restore, undone again.
		const there = await w.pulled();
		const before = await a.rows();
		await w.put(
			Object.fromEntries(
				Object.entries(before)
					.filter(([, r]) => isOfTransfer(r))
					.map(([record, { table, row: r }]) => [
						record,
						{ table, id: String(r.id), deleted: true },
					]),
			),
		);
		await a.sync();
		await w.restore(there);
		await a.sync();
		const [again] = await choices(a);
		expect(new Set(again?.rows.map((r) => r.change))).toEqual(
			new Set(["removed"]),
		);
		ok(await a.retry(again?.id as string));
		await a.sync();
		expect(await counted(a, w.id.cash)).toBe("300");
		expect(await counted(a, w.id.bank)).toBe("0");
	});

	/** Cash with money the budget counts, and an account with a transfer that took some of it, an expense and a typed balance. */
	async function accountInUse(w: World, a: Phone) {
		const record = recordId(p, w.keys, "AssetAccount", w.id.cash);
		const { row: cash } = (await a.rows())[record] as SealedRow;
		const counts = { ...cash, countedUnits: "300" };
		await w.put({ [record]: { table: "AssetAccount", row: counts } as never });
		await a.sync();
		const backup = await w.pulled();
		const { id } = await make(a, "accounts.create", {
			name: "New",
			balance: "1000",
		});
		await a.sync();
		const counted = { from: w.id.cash, to: id, amount: "24", counted: "5" };
		await make(a, "transfers.create", counted);
		await make(a, "expenses.create", {
			...spend(w, "Taxi", "4"),
			accountId: id,
		});
		await make(a, "accounts.updateBalance", { id, balance: "900" });
		await a.sync();
		const money = async (phone: Phone) =>
			Promise.all(
				[id, w.id.cash].map(async (one) => {
					const { balance, countedUnits } = (await row(phone, one)) ?? {};
					return [balance, countedUnits];
				}),
			);
		expect(await money(a)).toEqual([
			["900", "5"],
			["976", "295"],
		]);
		return { id, backup, money };
	}
	const keepAll = async (phone: Phone) => {
		const undos: string[] = [];
		for (const { id } of await choices(phone))
			undos.push(ok<{ undo: string }>(await phone.retry(id)).undo);
		return undos;
	};

	it("an account that is kept holds what its entries say, the ones the server still had among them (seed 9401462)", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const { id, money } = await accountInUse(w, a);
		await b.sync();
		const had = await money(a);
		// The disk of the server lost the account, and the head with it.
		const lost = [recordId(p, w.keys, "AssetAccount", id), headId(p, w.keys)];
		await w.restore((await w.pulled()).filter((r) => !lost.includes(r.id)));
		await makesHead(w, a);
		expect((await choices(a)).map(tablesOf)).toEqual([["AssetAccount"]]);
		await keepAll(a);
		await agree(w, { [id]: 1000 }, a, b);
		expect(await money(a)).toEqual(had);
	});

	it("an account that is kept with its transfer counts the units of it once", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const { id, backup, money } = await accountInUse(w, a);
		const had = await money(a);
		await w.restore(backup);
		await a.sync();
		await keepAll(a);
		await agree(w, { [id]: 1000 }, a, b);
		expect(await money(a)).toEqual(had);
	});

	/**
	 * Cash with 300 the budget counts, and a jar opened empty: 100 comes in, all
	 * counted, 90 is spent, and 50 comes in that is not. The jar holds 60, and the
	 * budget counts 10 of it. `backups`: the vault before each step.
	 */
	async function jarInUse(w: World, a: Phone) {
		const cash = recordId(p, w.keys, "AssetAccount", w.id.cash);
		const row = { ...(await a.rows())[cash]?.row, countedUnits: "300" };
		await w.put({ [cash]: { table: "AssetAccount", row } as never });
		await a.sync();
		const backups = [await w.pulled()];
		const { id } = await make(a, "accounts.create", {
			name: "Jar",
			balance: "0",
		});
		const steps = [
			["transfers.create", { from: w.id.cash, amount: "100", counted: "100" }],
			["expenses.create", { ...spend(w, "Shoes", "90"), accountId: id }],
			["transfers.create", { from: w.id.bank, amount: "50" }],
		] as const;
		for (const [route, input] of steps) {
			await a.sync();
			backups.push(await w.pulled());
			await make(a, route, { to: id, ...input });
		}
		await a.sync();
		const money = async () => {
			const all = Object.values(await a.rows());
			return [id, w.id.cash].map((one) => {
				const is = all.find((r) => r.row.id === one)?.row;
				return is && `${is.balance}, ${is.countedUnits} counted`;
			});
		};
		expect(await money()).toEqual(["60, 10 counted", "900, 200 counted"]);
		return { id, backups, money };
	}
	/** Every order of the numbers below `n`. */
	const ordersOf = (n: number): number[][] => {
		let orders: number[][] = [[]];
		for (let one = 0; one < n; one++)
			orders = orders.flatMap((order) =>
				[...order, one].map((_, at) => [
					...order.slice(0, at),
					one,
					...order.slice(at),
				]),
			);
		return orders.sort((a, b) => (a.join() < b.join() ? -1 : 1));
	};

	it.each([0, 1, 2, 3])(
		"an account counts what it did once all that a restore took is kept, in whatever order, and what the server had once that is undone (%i steps before it)",
		async (step) => {
			const lost = 4 - step;
			// Of 24 orders every fifth will do: each of the four comes first and last in one.
			const orders = ordersOf(lost);
			for (const order of orders.filter((_, n) => lost < 4 || n % 5 === 0)) {
				const w = await newWorld();
				const [a] = await w.phones(1);
				const { backups, money } = await jarInUse(w, a);
				await w.restore(backups[step] ?? []);
				await a.sync();
				const start = await money();
				const listed = await choices(a);
				expect(listed).toHaveLength(lost);
				const undos: string[] = [];
				for (const n of order) {
					const { id } = listed[n] as Choice;
					// The account may have come with what was kept before it.
					if (!(await choices(a)).some((c) => c.id === id)) continue;
					undos.push(ok<{ undo: string }>(await a.retry(id)).undo);
					await a.sync();
					// With the first transfer alone it counts all of it, as it did then.
					const [jar] = await money();
					if (jar?.startsWith("100,")) expect(jar).toBe("100, 100 counted");
				}
				expect(await money(), String(order)).toEqual([
					"60, 10 counted",
					"900, 200 counted",
				]);
				// Not the other way round, but the first one last: it may have brought the
				// account, which is not taken out while it is used.
				const [first, ...rest] = undos;
				for (const token of [...rest, first]) {
					ok(await a.do("sync.undo", { token }));
					await a.sync();
				}
				expect(await money(), String(order)).toEqual(start);
			}
		},
	);

	it("an account that came back with its transfer and was kept by itself too goes with the undo of the last of the two", async () => {
		for (const how of ["transfer first", "account first", "at once"]) {
			const isTransferFirst = how !== "account first";
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const backup = await w.pulled();
			const { id } = await make(a, "accounts.create", {
				name: "Jar",
				balance: "15",
			});
			await a.sync();
			const some = { from: w.id.cash, to: id, amount: "20" };
			await make(a, "transfers.create", some);
			await a.sync();
			await w.restore(backup);
			await a.sync();
			// The transfer brings the account, and then that is kept as well.
			const all = await choices(a);
			all.sort((x) => (x.rows.length > 1 ? -1 : 1));
			expect(all.map((x) => x.rows.length)).toEqual([3, 1]);
			const undos: string[] = [];
			for (const one of all)
				undos.push(ok<{ undo: string }>(await a.retry(one.id)).undo);
			if (how !== "at once") await a.sync();
			expect(await balanceOf(a, id)).toBe("35");
			const [transfer, account] = undos as [string, string];
			// The person chose the account, and the transfer uses it: that one first.
			if (!isTransferFirst)
				expect(await a.do("sync.undo", { token: account })).toMatchObject({
					error: { code: "still_used" },
				});
			ok(await a.do("sync.undo", { token: transfer }));
			await a.sync();
			const left = await row(await w.fresh(), id);
			expect(left?.balance, how).toBe("15");
			// The account stays, so it is not listed with the transfer again.
			expect((await choices(a)).flatMap(tablesOf), how).toEqual([
				"AccountLeg",
				"AccountLeg",
				"Transfer",
			]);
			ok(await a.do("sync.undo", { token: account }));
			await a.sync();
			expect(await row(await w.fresh(), id)).toBeUndefined();
			// Listed as before, and good to keep again.
			for (const one of await choices(a)) ok(await a.retry(one.id));
			const fresh = await agree(w, { [id]: 15 }, a, b);
			expect(await balanceOf(fresh, id)).toBe("35");
		}
	});

	it("an account that a kept transfer brought back is listed with it again by the undo, as its own choice went when it was back", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		const jar = { name: "Jar", balance: "15" };
		const { id } = await make(a, "accounts.create", jar);
		await a.sync();
		const some = { from: w.id.cash, to: id, amount: "20" };
		await make(a, "transfers.create", some);
		await a.sync();
		await w.restore(backup);
		await a.sync();
		const transfer = (await choices(a)).find((c) => c.rows.length > 1);
		const { undo } = ok<{ undo: string }>(
			await a.retry(transfer?.id as string),
		);
		await a.sync();
		expect(await choices(a)).toEqual([]);
		ok(await a.do("sync.undo", { token: undo }));
		await a.sync();
		expect(await row(await w.fresh(), id)).toBeUndefined();
		const [again, ...others] = await choices(a);
		expect(others).toEqual([]);
		expect(tablesOf(again as Choice)).toEqual([
			"AccountLeg",
			"AccountLeg",
			"AssetAccount",
			"Transfer",
		]);
		ok(await a.retry(again?.id as string));
		const fresh = await agree(w, { [id]: 15 }, a, b);
		expect(await balanceOf(fresh, id)).toBe("35");
	});

	it("an account that the first of two kept choices brought stays for the second when the first is undone, also when all goes in one upload", async () => {
		for (const isAtOnce of [true, false]) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const backup = await w.pulled();
			const jar = { name: "Jar", balance: "15" };
			const { id } = await make(a, "accounts.create", jar);
			await a.sync();
			const taxi = { ...spend(w, "Taxi", "4"), accountId: id };
			await make(a, "expenses.create", taxi);
			await a.sync();
			const some = { from: w.id.cash, to: id, amount: "20" };
			await make(a, "transfers.create", some);
			await a.sync();
			await w.restore(backup);
			await a.sync();
			const all = await choices(a);
			const about = (table: string) =>
				all.find(({ rows }) => rows.some((r) => r.table === table))?.id;
			const { undo } = ok<{ undo: string }>(
				await a.retry(about("Expense") as string),
			);
			const last = ok<{ undo: string }>(
				await a.retry(about("Transfer") as string),
			).undo;
			if (!isAtOnce) await a.sync();
			ok(await a.do("sync.undo", { token: undo }));
			await a.sync();
			expect((await a.issues()).map((i) => i.kind)).not.toContain("refused");
			const fresh = await agree(w, { [id]: 15 }, a, b);
			expect(await titles(fresh)).toEqual(["Lunch"]);
			expect(await balanceOf(fresh, id)).toBe("35");
			// Nobody needs it once the second is undone, and it is listed with that.
			ok(await a.do("sync.undo", { token: last }));
			await a.sync();
			expect(await row(await w.fresh(), id)).toBeUndefined();
			expect((await choices(a)).flatMap(tablesOf)).toContain("AssetAccount");
		}
	});

	it("what was bought from an account that a Keep brings by the time it is sent stays, with the account, when that Keep is undone", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		const jar = { name: "Jar", balance: "15" };
		const { id } = await make(a, "accounts.create", jar);
		await a.sync();
		const there = await w.pulled();
		const buy = (title: string) =>
			make(a, "expenses.create", {
				...spend(w, title, "4"),
				accountId: id,
			});
		await buy("Taxi");
		await a.sync();
		await w.restore(there);
		await a.sync();
		const [choice] = await choices(a);
		const { undo } = ok<{ undo: string }>(await a.retry(choice?.id as string));
		await buy("Bus");
		ok(await a.do("sync.undo", { token: undo }));
		// By the time it is sent the Keep brings the account too, and the bus uses that.
		await w.restore(backup);
		await a.sync();
		expect((await a.issues()).map((i) => i.kind)).not.toContain("refused");
		const fresh = await w.fresh();
		expect(await titles(fresh)).toEqual(["Bus", "Lunch"]);
		// By hand: 15 less 4 for the bus.
		expect((await books(fresh, { [id]: 15 }))[id]).toEqual([11, 11]);
		await b.sync();
		expect(await balanceOf(b, id)).toBe("11");
	});

	it("an account whose balance was in question asks again when it is kept, and when its kept deletion is undone", async () => {
		for (const isDeleted of [false, true]) {
			const w = await newWorld();
			const [a] = await w.phones(1);
			const backup = await w.pulled();
			const jar = { name: "Jar", balance: "15" };
			const { id } = await make(a, "accounts.create", jar);
			await a.sync();
			const record = recordId(p, w.keys, "AssetAccount", id);
			const { row: account } = (await a.rows())[record] as SealedRow;
			const asked = { table: "AssetAccount", row: account, check: true };
			await w.put({ [record]: asked as never });
			await a.sync();
			const there = await w.pulled();
			const asks = async () =>
				(await a.issues()).flatMap((i) =>
					i.kind === "check_balance" ? [i.account.id] : [],
				);
			expect(await asks()).toEqual([id]);
			if (isDeleted) {
				ok(await a.do("accounts.delete", { id }));
				await a.sync();
			}
			await w.restore(isDeleted ? there : backup);
			await a.sync();
			const undos = await keepAll(a);
			await a.sync();
			if (isDeleted) {
				expect(await asks()).toEqual([]);
				for (const token of undos) ok(await a.do("sync.undo", { token }));
				await a.sync();
			}
			expect(await asks(), String(isDeleted)).toEqual([id]);
			expect(await balanceOf(a, id)).toBe("15");
			if (isDeleted) continue;
			for (const token of undos) ok(await a.do("sync.undo", { token }));
			await a.sync();
			expect(await asks()).toEqual([]);
			await keepAll(a);
			await a.sync();
			expect(await asks()).toEqual([id]);
		}
	});

	it("an account whose entries went while its own record waited under a damaged head asks for its balance when it is kept (seed 11600625)", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const jar = { name: "Jar", balance: "15" };
		const { id } = await make(a, "accounts.create", jar);
		await a.sync();
		const out = { from: id, to: w.id.bank, amount: "19" };
		await make(a, "transfers.create", out);
		await a.sync();
		await b.sync();
		const backup = await w.pulled();
		const into = { from: w.id.cash, to: id, amount: "34" };
		await make(a, "transfers.create", into);
		await a.sync();
		await w.restore(backup);
		await b.sync();
		ok(await b.do("accounts.delete", { id }));
		await b.sync();
		// The phone takes in that the leg went, and keeps its own copy of the account.
		const head = headId(p, w.keys);
		await w.backend.damage(head);
		await a.sync();
		await b.sync();
		await b.discard(head);
		await b.sync();
		await a.sync();
		const all = await choices(a);
		const account = all.find((c) => tablesOf(c).includes("AssetAccount"));
		ok(await a.retry(account?.id as string));
		await a.sync();
		const left = await balanceOf(a, id);
		console.log(
			"LEFT",
			left,
			(await a.issues()).map((i) => i.kind),
			all.map(tablesOf),
		);
		// Nobody can say what it held before the leg that is gone.
		expect(await balanceOf(a, id)).not.toBe("15");
		expect(await a.issues()).toContainEqual(
			expect.objectContaining({
				kind: "check_balance",
				account: { id, name: "Jar" },
			}),
		);
	});

	for (const way of ["kept once and taken back", "restored again"] as const)
		it(`an account whose entries went while nobody could read its record asks for its balance when it is kept: ${way} (seed 20000235)`, async () => {
			const goes = async () => {
				const w = await newWorld();
				const { a, id, jar, empty } = await jarWaits(w);
				if (way === "restored again") await w.restore(empty);
				else {
					await givenUpElsewhere(w, jar);
					await a.sync();
					const account = (await choices(a)).find((c) =>
						tablesOf(c).includes("AssetAccount"),
					);
					const kept = await a.retry(account?.id as string);
					const { undo } = ok<{ undo: string }>(kept);
					ok(await a.do("sync.undo", { token: undo }));
				}
				await a.sync();
				return { a, id };
			};
			// By hand it is 15 without the taxi. The phone had -5 with it, and no entry
			// that says so any more: nobody can tell, so the person is asked.
			const without = await goes();
			expect(
				await decideOnJar(without.a, without.id, "without them"),
			).toMatchObject({ balance: "-5", asked: [[without.id, false]] });
			// 15 less 20 is -5, and the taxi goes off the -5 once more.
			const first = await goes();
			expect(await decideOnJar(first.a, first.id, "jar first")).toMatchObject({
				balance: "-25",
				asked: [[first.id, false]],
			});
			// The taxi brings the jar as it was before it: 15 less 20, and no question.
			const last = await goes();
			expect(await decideOnJar(last.a, last.id, "jar last")).toMatchObject({
				balance: "-5",
				asked: [],
			});
		});

	it("nor can anybody say what the budget counts of it: the question names the budget, and none comes when the entry brings the account", async () => {
		for (const [how, balance, counted, isAsked] of [
			// By hand 15 and none counted: the 120 came with the transfer.
			["without them", "135", "120", true],
			// 135 with 120 counted, and the 120 is in there twice.
			["jar first", "255", "240", true],
			["jar last", "135", "120", false],
		] as const) {
			const w = await newWorld();
			const { a, id, empty } = await jarWaits(w, { moves: true });
			await w.restore(empty);
			await a.sync();
			expect(await decideOnJar(a, id, how), how).toEqual({
				balance,
				counted,
				asked: isAsked ? [[id, true]] : [],
			});
			// The other side of the transfer is right in any order: 1000 less 120, 300 less 120.
			const cash = await row(a, w.id.cash);
			expect([cash?.balance, cash?.countedUnits], how).toEqual(
				how === "without them" ? ["1000", "300"] : ["880", "180"],
			);
		}
	});

	it("an account nothing ever moved asks as well after such a restore: its entries may have gone, and no copy says", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const empty = await w.pulled();
		const { id } = await make(a, "accounts.create", {
			name: "Jar",
			balance: "15",
		});
		await a.sync();
		await w.restore(await w.pulled());
		await w.backend.damage(recordId(p, w.keys, "AssetAccount", id), {
			key: true,
		});
		for (let n = 0; n < 2; n++) await a.sync();
		expect((await a.issues()).map((i) => i.kind)).toEqual(["unreadable"]);
		await w.restore(empty);
		await a.sync();
		await keepAll(a);
		await a.sync();
		expect(await balanceOf(a, id)).toBe("15");
		expect((await a.issues()).map((i) => i.kind)).toEqual(["check_balance"]);
	});

	it("an account that was unread asks nothing when the phone's copy is of that very version, also once it went back", async () => {
		for (const goesBack of [false, true]) {
			const w = await newWorld();
			const [a] = await w.phones(1);
			const empty = await w.pulled();
			const jar = { name: "Jar", balance: "15" };
			const { id } = await make(a, "accounts.create", jar);
			await make(a, "expenses.create", {
				...spend(w, "Taxi", "20"),
				accountId: id,
			});
			await a.sync();
			const record = recordId(p, w.keys, "AssetAccount", id);
			await w.backend.damage(record, { key: true });
			for (let n = 0; n < 2; n++) await a.sync();
			if (goesBack) {
				await a.discard(record);
				for (let n = 0; n < 2; n++) await a.sync();
			}
			expect((await a.issues()).map((i) => i.kind)).toEqual(
				goesBack ? [] : ["unreadable"],
			);
			// Lost with its taxi in one restore: 15 before it, and -5 with it.
			await w.restore(empty);
			await a.sync();
			expect(await decideOnJar(a, id, "jar first")).toMatchObject({
				balance: "-5",
				asked: [],
			});
		}
	});

	it("a balance the person said is right is not asked about again by a Keep of a transfer from before that", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const record = recordId(p, w.keys, "AssetAccount", w.id.bank);
		const { row: account } = (await a.rows())[record] as SealedRow;
		const asked = { table: "AssetAccount", row: account, check: true };
		await w.put({ [record]: asked as never });
		await a.sync();
		const there = await w.pulled();
		const some = { from: w.id.cash, to: w.id.bank, amount: "20" };
		await make(a, "transfers.create", some);
		await a.sync();
		await w.restore(there);
		await a.sync();
		await a.discard(record);
		await a.sync();
		await keepAll(a);
		await a.sync();
		expect(await a.issues()).toEqual([]);
		expect(await balanceOf(a, w.id.bank)).toBe("1020");
	});

	it("the undo of the second Keep of a row takes it out, when a restore took what the first one did", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		await make(a, "expenses.create", spend(w, "Taxi", "100"));
		await a.sync();
		const tokens: string[] = [];
		for (let n = 0; n < 2; n++) {
			await w.restore(backup);
			await a.sync();
			tokens.push(...(await keepAll(a)));
			await a.sync();
			expect(await titles(a)).toEqual(["Lunch", "Taxi"]);
		}
		expect(tokens).toHaveLength(2);
		// The second put it in itself, though the first one that did still stands.
		const { rows } = JSON.parse(tokens[1] as string);
		const named = rows.map((r: SetAsideRow) => `${r.table}:${r.rowId}`);
		expect(new Set(named).size).toBe(named.length);
		await a.restart();
		ok(await a.do("sync.undo", { token: tokens[1] }));
		expect(await balanceOf(a, w.id.cash)).toBe("1000");
		const fresh = await agree(w, {}, a, b);
		expect(await titles(fresh)).toEqual(["Lunch"]);
		expect(await choices(a)).toHaveLength(1);
	});

	it("an ordinary deletion of a row that was put back after a restore once is no loss for anybody", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const { expense } = await make(
			a,
			"expenses.create",
			spend(w, "Taxi", "100"),
		);
		await a.sync();
		await b.sync();
		await w.restore(await w.pulled());
		const record = recordId(p, w.keys, "Expense", expense.id);
		await w.backend.damage(record);
		for (const phone of [b, a, b]) await phone.sync();
		// The mark of a copy of no known age, which the deletion carries on.
		expect((await b.rows())[record]).toMatchObject({ mended: { from: 0 } });
		ok(await a.do("expenses.delete", { params: { id: expense.id } }));
		await a.sync();
		const fresh = await agree(w, {}, a, b);
		expect(await titles(fresh)).toEqual(["Lunch"]);
		for (const phone of [a, b]) expect(await phone.issues()).toEqual([]);
	});

	it("a choice that is kept after the undo of the one that brought its account can be undone too", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const backup = await w.pulled();
		const jar = { name: "Jar", balance: "15" };
		const { id } = await make(a, "accounts.create", jar);
		await a.sync();
		const some = { from: w.id.cash, to: id, amount: "20" };
		await make(a, "transfers.create", some);
		await a.sync();
		await w.restore(backup);
		await a.sync();
		const all = await choices(a);
		all.sort((x) => (x.rows.length > 1 ? -1 : 1));
		const keep = async (choice: Choice | undefined) =>
			ok<{ undo: string }>(await a.retry(choice?.id as string)).undo;
		// All three in one upload, in this order.
		ok(await a.do("sync.undo", { token: await keep(all[0]) }));
		const token = await keep(all[1]);
		await a.sync();
		expect(await balanceOf(a, id)).toBe("15");
		ok(await a.do("sync.undo", { token }));
		await a.sync();
		expect(await row(await w.fresh(), id)).toBeUndefined();
	});

	it("the undo of a Keep that found a part of its choice there leaves that part to whoever put it in", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		await make(a, "accounts.updateBalance", { id: w.id.cash, balance: "1285" });
		await a.sync();
		await b.sync();
		await w.restore(backup);
		// The day gets a newer balance, so of the choice only the leg goes in.
		const c = await w.fresh();
		const same = { id: w.id.cash, balance: "1000" };
		await make(c, "accounts.updateBalance", same);
		await c.sync();
		await a.sync();
		await b.sync();
		ok(await b.retry((await choices(b))[0]?.id as string));
		await b.sync();
		await a.sync();
		const [choice] = await choices(a);
		const { undo } = ok<{ undo: string }>(await a.retry(choice?.id as string));
		await a.sync();
		ok(await a.do("sync.undo", { token: undo }));
		await a.sync();
		expect(await balanceOf(await w.fresh(), w.id.cash)).toBe("1285");
		expect((await choices(a)).map((x) => x.rows)).toEqual([choice?.rows]);
	});

	it("a transfer that is kept before the income it took units from leaves the same units as after it", async () => {
		for (const isIncomeFirst of [true, false]) {
			const w = await newWorld();
			const [a] = await w.phones(1);
			const backup = await w.pulled();
			const rowOf = (id: string) => w.rows.find((r) => r.row.id === id)?.row;
			const cash = { balance: "2000", countedUnits: "200" };
			const times = { row: "2026-12-24T12:00:30.000Z" };
			const [salary, inType] = ["salary", "INCOME"];
			await w.put({
				[recordId(p, w.keys, "Expense", salary)]: {
					table: "Expense",
					times,
					row: {
						...rowOf(w.id.lunch),
						id: salary,
						title: "Salary",
						amount: "1000",
						direction: "IN",
						inType,
					} as never,
				},
				[recordId(p, w.keys, "AccountLeg", "in")]: {
					table: "AccountLeg",
					times,
					row: wholeRow("AccountLeg", {
						id: "in",
						userId: w.userId,
						accountId: w.id.cash,
						currency: "ARS",
						amount: "1000",
						countedUnits: "200",
						source: inType,
						expenseId: salary,
						date: "2026-12-20T00:00:00.000Z",
					}).row as never,
				},
				[recordId(p, w.keys, "AssetAccount", w.id.cash)]: {
					table: "AssetAccount",
					row: { ...rowOf(w.id.cash), ...cash } as never,
				},
			});
			await a.sync();
			const { cash: from, bank: to } = w.id;
			const some = { from, to, amount: "100", counted: "50" };
			await make(a, "transfers.create", some);
			await a.sync();
			await w.restore(backup);
			await a.sync();
			const isIncome = ({ rows }: Choice) =>
				rows.some((r) => r.rowId === salary);
			const all = await choices(a);
			expect(all).toHaveLength(2);
			all.sort((x) => (isIncome(x) === isIncomeFirst ? -1 : 1));
			for (const { id } of all) ok(await a.retry(id));
			await a.sync();
			expect(await row(a, from)).toMatchObject({
				balance: "1900",
				countedUnits: "150",
			});
			expect(await row(a, to)).toMatchObject({
				balance: "1100",
				countedUnits: "50",
			});
		}
	});

	it("what somebody typed of the units since stays under a kept transfer, and what a lost move of units counted does not come with another entry", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const cash = recordId(p, w.keys, "AssetAccount", w.id.cash);
		const typed = async (countedUnits: string, more = {}) => {
			const row = { ...(await a.rows())[cash]?.row, countedUnits };
			const account = { table: "AssetAccount", row } as never;
			await w.put({ [cash]: account, ...more });
			await a.sync();
		};
		const units = async () => (await row(a, w.id.cash))?.countedUnits;
		const [from, to] = [w.id.cash, w.id.bank];
		await typed("300");
		const backup = await w.pulled();
		await make(a, "transfers.create", {
			from,
			to,
			amount: "100",
			counted: "100",
		});
		await a.sync();
		await w.restore(backup);
		await a.sync();
		await typed("350");
		for (const { id } of await choices(a)) ok(await a.retry(id));
		await a.sync();
		expect(await units()).toBe("250");

		const there = await w.pulled();
		await typed("290", {
			[recordId(p, w.keys, "WealthTransfer", "in")]: {
				table: "WealthTransfer",
				times: { row: "2026-12-24T12:00:00.000Z" },
				row: wholeRow("WealthTransfer", {
					id: "in",
					bookId: w.id.book,
					assetAccountId: w.id.cash,
					countOnly: true,
					direction: "FROM_WEALTH",
					actorUserId: w.userId,
					amount: "40",
				}).row as never,
			},
		});
		await make(a, "expenses.create", spend(w, "Taxi", "10"));
		await a.sync();
		expect(await units()).toBe("290");
		await w.restore(there);
		await a.sync();
		ok(await a.retry((await withTitle(a, "Taxi")).id));
		await a.sync();
		expect(await units()).toBe("250");
	});

	it("an account whose copy went back without the units of an entry counts them from then on, whatever its part was when the loss was found", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const cash = recordId(p, w.keys, "AssetAccount", w.id.cash);
		const typed = async (countedUnits: string) => {
			const more = { balance: "1000", countedUnits };
			const row = { ...(await a.rows())[cash]?.row, ...more };
			await w.put({ [cash]: { table: "AssetAccount", row } as never });
			await a.sync();
		};
		await typed("300");
		const backup = await w.pulled();
		for (const title of ["Taxi", "Bus"]) {
			await make(a, "expenses.create", spend(w, title, "10"));
			await a.sync();
		}
		await w.restore(backup);
		// The server's copy says less when the loss is found, and is right later.
		await typed("296");
		await typed("300");
		ok(await a.retry((await withTitle(a, "Taxi")).id));
		await a.sync();
		expect((await row(a, w.id.cash))?.countedUnits).toBe("300");
	});

	it("the units of an entry nobody can read when the loss is found are not counted twice once it is read", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const leg = recordId(p, w.keys, "AccountLeg", "income");
		const cash = recordId(p, w.keys, "AssetAccount", w.id.cash);
		const { row: account } = (await a.rows())[cash] as SealedRow;
		await w.put({
			[leg]: {
				table: "AccountLeg",
				row: wholeRow("AccountLeg", {
					id: "income",
					userId: w.userId,
					accountId: w.id.cash,
					currency: "ARS",
					amount: "0",
					countedUnits: "300",
					source: "INCOME",
					date: "2026-12-20T00:00:00.000Z",
				}).row as never,
			},
			[cash]: {
				table: "AssetAccount",
				row: { ...account, countedUnits: "300" },
			} as never,
		});
		await a.sync();
		const backup = await w.pulled();
		for (const title of ["Taxi", "Bus"]) {
			await make(a, "expenses.create", spend(w, title, "10"));
			await a.sync();
		}
		await w.restore(backup);
		await w.backend.damage(leg);
		await a.sync();
		// The phone's copy of the leg is back, and one of the two is kept.
		await a.sync();
		ok(await a.retry((await withTitle(a, "Taxi")).id));
		await a.sync();
		expect(await row(a, w.id.cash)).toMatchObject({
			balance: "990",
			countedUnits: "300",
		});
	});

	it("an account counts what it did when only its own record was lost and is kept, and when its deletion was kept and that is undone", async () => {
		for (const how of ["lost", "deleted"]) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const { id, money } = await jarInUse(w, a);
			await b.sync();
			const there = await w.pulled();
			const had = await money();
			if (how === "lost") {
				const record = recordId(p, w.keys, "AssetAccount", id);
				// The disk of the server lost the account, and the head with it.
				const lost = [record, headId(p, w.keys)];
				await w.restore(there.filter((r) => !lost.includes(r.id)));
				await makesHead(w, a);
				await keepAll(a);
			} else {
				ok(await a.do("accounts.delete", { id }));
				await a.sync();
				await w.restore(there);
				await a.sync();
				const undos = await keepAll(a);
				await a.sync();
				expect(await money()).toEqual([undefined, "900, 200 counted"]);
				for (const token of undos) ok(await a.do("sync.undo", { token }));
			}
			await agree(w, { [id]: 0 }, a, b);
			expect(await money(), how).toEqual(had);
		}
	});

	it("the undo of a kept deletion of an account brings it back with what it held", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const { id, money } = await accountInUse(w, a);
		const [had, there] = [await money(a), await w.pulled()];
		ok(await a.do("accounts.delete", { id }));
		await a.sync();
		await w.restore(there);
		await a.sync();
		const undos = await keepAll(a);
		await a.sync();
		expect(await row(a, id)).toBeUndefined();
		for (const token of undos) {
			const undo = w.action("x", { token });
			ok(await a.store.write({ ...undo, route: ["sync", "undo"] }));
		}
		await agree(w, { [id]: 1000 }, a, b);
		expect(await money(a)).toEqual(had);
	});

	it("the person's own link on a shared cost is a record while it says something, and is kept like any other", async () => {
		const w = await newWorld();
		w.shared.push(...sharedCost(w));
		const [a, b] = await w.phones(2);
		const id = "my-share";
		const link = recordId(p, w.keys, "SplitParticipant", id);
		const linked = (phone: Phone) => phone.read("test.linked", { id });
		const backup = await w.pulled();
		ok(await a.do("test.link", { id, categoryId: w.id.red }));
		await a.sync();
		await b.sync();
		expect(await linked(b)).toBe(w.id.red);
		expect((await b.rows())[link]?.row).toEqual({
			id,
			categoryId: w.id.red,
			categorySource: "USER",
		});
		await w.restore(backup);
		await a.sync();
		expect(await linked(a)).toBe(null);
		const [choice] = await choices(a);
		expect(choice?.rows).toMatchObject([
			{ table: "SplitParticipant", change: "edited" },
		]);
		ok(await a.retry(choice?.id as string));
		await a.sync();
		await b.sync();
		expect(await b.issues()).toEqual([]);
		expect(await linked(b)).toBe(w.id.red);
		// Taken off, it says nothing any more, and there is no record of it.
		ok(await a.do("test.link", { id, categoryId: null }));
		await a.sync();
		await b.sync();
		expect(await linked(b)).toBe(null);
		expect((await b.rows())[link]).toBeUndefined();
	});

	it("the person's own link that was given up keeps its mark under a new one, which wins", async () => {
		const w = await newWorld();
		w.shared.push(...sharedCost(w));
		const [a] = await w.phones(1);
		const id = "my-share";
		const link = recordId(p, w.keys, "SplitParticipant", id);
		ok(await a.do("test.link", { id, categoryId: w.id.red }));
		await a.sync();
		await w.backend.damage(link);
		const fresh = await w.fresh();
		await fresh.discard(link);
		await fresh.sync();
		ok(await fresh.do("test.link", { id, categoryId: w.id.blue }));
		await fresh.sync();
		expect(await fresh.store.period.owed()).toEqual([link]);
		await agree(w, {}, a, fresh);
		expect(await a.issues()).toEqual([]);
		expect(await a.read("test.linked", { id })).toBe(w.id.blue);
		expect(await fresh.store.period.owed()).toEqual([]);
	});

	it("a link another phone made is not taken for one that never got there under a lost head", async () => {
		const w = await newWorld();
		w.shared.push(...sharedCost(w));
		const [a, b] = await w.phones(2);
		const id = "my-share";
		const head = headId(p, w.keys);
		ok(await a.do("test.link", { id, categoryId: w.id.red }));
		ok(await b.do("test.link", { id, categoryId: w.id.blue }));
		b.faults.writes = async () => {
			throw new Error("offline");
		};
		await b.sync();
		b.faults.writes = undefined;
		await a.sync();
		await w.backend.damage(head);
		for (let n = 0; n < 2; n++) await a.sync();
		await a.discard(head);
		await a.sync();
		expect(await b.sync()).toMatchObject({ sent: 1 });
		await a.sync();
		expect(await a.read("test.linked", { id })).toBe(w.id.blue);
	});

	it("an edit is set aside also when the cursor was thrown away before the restore was noticed", async () => {
		// By conflicts nothing explains, or by the person who asked to read a record again.
		for (const how of ["conflicts", "retry"]) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const backup = await w.pulled();
			ok(await a.do("expenses.update", lunch(w, { title: "Dinner" })));
			await a.sync();
			if (how === "conflicts") {
				ok(await a.do("categories.update", { id: w.id.red, name: "Rojo" }));
				a.faults.writes = async () => {
					throw Object.assign(new Error(), { status: 409, code: "conflict" });
				};
				expect(await a.sync()).toMatchObject({ status: "syncing" });
				a.faults.writes = undefined;
			} else {
				const head = headId(p, w.keys);
				await w.backend.damage(recordId(p, w.keys, "Category", w.id.red), {
					key: true,
				});
				await a.sync();
				const [issue] = await a.issues();
				expect(issue?.id).not.toBe(head);
				await a.retry(issue?.id as string);
			}
			await w.restore(backup);
			await b.sync();
			for (const amount of ["20", "30", "40"]) {
				ok(await b.do("expenses.update", lunch(w, { amount })));
				await b.sync();
			}
			await a.sync();
			expect(await withTitle(a, "Dinner"), how).toMatchObject({
				rows: [{ change: "edited", columns: ["title"] }],
			});
		}
	});

	it("a kept transfer into an empty account brings the units the budget counted", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const leg = recordId(p, w.keys, "AccountLeg", "income");
		const cash = recordId(p, w.keys, "AssetAccount", w.id.cash);
		const rows = await a.rows();
		await w.put({
			[leg]: {
				table: "AccountLeg",
				row: wholeRow("AccountLeg", {
					id: "income",
					userId: w.userId,
					accountId: w.id.cash,
					currency: "ARS",
					amount: "300",
					countedUnits: "300",
					source: "INCOME",
					date: "2026-12-20T00:00:00.000Z",
				}).row as never,
			},
			[cash]: {
				...rows[cash],
				row: { ...rows[cash]?.row, balance: "1300", countedUnits: "300" },
			} as never,
		});
		const { id } = await make(a, "accounts.create", {
			name: "Jar",
			balance: "0",
		});
		await a.sync();
		const backup = await w.pulled();
		await make(a, "transfers.create", {
			from: w.id.cash,
			to: id,
			amount: "200",
			counted: "120",
		});
		await a.sync();
		const before = (await row(a, id))?.countedUnits;
		expect(before).toBe("120");
		await w.restore(backup);
		await a.sync();
		ok(await a.retry((await choices(a))[0]?.id as string));
		const fresh = await agree(w, { [id]: 0 }, a);
		expect(await row(fresh, id)).toMatchObject({
			balance: "200",
			countedUnits: "120",
		});
		expect((await row(fresh, w.id.cash))?.countedUnits).toBe("180");
	});

	it("a kept budget move is held to what the envelope has now", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		const move = (id: string, amount: string) => ({
			id,
			fromEnvelopeId: w.id.food,
			toEnvelopeId: w.id.fun,
			amount,
		});
		ok(await a.do("budget.move", move("m1", "80")));
		await a.sync();
		await w.restore(backup);
		await b.sync();
		ok(await b.do("budget.move", move("m2", "80")));
		await b.sync();
		await a.sync();
		const [choice] = await choices(a);
		expect(await a.retry(choice?.id as string)).toMatchObject({
			error: { code: "not_enough_left" },
		});
		// Still listed, and possible once the money is back.
		expect(await choices(a)).toHaveLength(1);
		ok(
			await b.do("budget.move", {
				id: "m3",
				fromEnvelopeId: w.id.fun,
				toEnvelopeId: w.id.food,
				amount: "80",
			}),
		);
		await b.sync();
		await a.sync();
		ok(await a.retry(choice?.id as string));
		await agree(w, {}, a, b);
		expect(await b.read("budget.held", { id: w.id.food })).toBe(20);
	});

	it("money moved in without an income is not kept: its row does not say how many units it counted", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const backup = await w.pulled();
		const id = recordId(p, w.keys, "WealthTransfer", "in");
		await w.put({
			[id]: {
				table: "WealthTransfer",
				times: { row: "2026-12-24T12:00:00.000Z" },
				row: wholeRow("WealthTransfer", {
					id: "in",
					bookId: w.id.book,
					assetAccountId: w.id.cash,
					countOnly: true,
					direction: "FROM_WEALTH",
					actorUserId: w.userId,
					amount: "50",
				}).row as never,
			},
		});
		await a.sync();
		await w.restore(backup);
		await a.sync();
		const [choice] = await choices(a);
		expect(choice?.rows[0]?.table).toBe("WealthTransfer");
		expect(await a.retry(choice?.id as string)).toMatchObject({
			error: { code: "cannot_keep" },
		});
		expect(await choices(a)).toHaveLength(1);
	});

	// ── Preview and undo of a kept choice ───────────────────────────────────

	const typed = (w: World, phone: Phone, balance: string) =>
		phone.do("accounts.updateBalance", { id: w.id.cash, balance });
	const previewed = async (phone: Phone, id: string) =>
		ok<{ balances: Record<string, [string, string]> }>(
			await phone.store.preview(id),
		).balances;

	it("the preview of a choice shows what keeping it does, a balance typed twice among it, and changes nothing", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		ok(await typed(w, a, "1500"));
		await a.sync();
		await w.restore(backup);
		await b.sync();
		ok(await typed(w, b, "1500"));
		await b.sync();
		await a.sync();
		const [choice] = await choices(a);
		const before = await a.rows();
		expect(await previewed(a, choice?.id as string)).toEqual({
			[w.id.cash]: ["1500", "2000"],
		});
		expect(await balanceOf(a, w.id.cash)).toBe("1500");
		expect(await a.rows()).toEqual(before);
		expect(await choices(a)).toHaveLength(1);
		expect((await a.sync()).sent).toBe(0);
		// It is what happens then.
		ok(await a.retry(choice?.id as string));
		expect(await balanceOf(a, w.id.cash)).toBe("2000");
	});

	it("the preview of a choice that cannot be kept says why, and of anything else that there is none", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		const move = (id: string) => ({
			id,
			fromEnvelopeId: w.id.food,
			toEnvelopeId: w.id.fun,
			amount: "80",
		});
		ok(await a.do("budget.move", move("m1")));
		await a.sync();
		await w.restore(backup);
		await b.sync();
		ok(await b.do("budget.move", move("m2")));
		await b.sync();
		await a.sync();
		const [choice] = await choices(a);
		expect(await a.store.preview(choice?.id as string)).toMatchObject({
			error: { code: "not_enough_left" },
		});
		expect(await a.store.preview("nothing")).toMatchObject({
			error: { code: "not_found" },
		});
		a.faults.noPreview = true;
		await a.restart();
		expect(await a.store.preview(choice?.id as string)).toMatchObject({
			error: { code: "no_preview" },
		});
	});

	it("a kept choice can be undone before and after it was sent: the rows go, the balances with them, and it is listed again", async () => {
		for (const when of ["before", "after", "after a restart"]) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const backup = await w.pulled();
			await make(a, "expenses.create", spend(w, "Taxi", "100"));
			ok(await typed(w, a, "1500"));
			ok(await a.do("expenses.update", lunch(w, { title: "Dinner" })));
			ok(await a.do("categories.create", { name: "Ropa" }));
			await a.sync();
			await w.restore(backup);
			await a.sync();
			const rows = await a.rows();
			for (const choice of await choices(a)) {
				const { undo } = ok<{ undo: string }>(await a.retry(choice.id));
				if (when !== "before") await a.sync();
				if (when === "after a restart") await a.restart();
				const route = ["sync", "undo"];
				const action = { ...w.action("x", { token: undo }), route };
				ok(await a.store.write(action));
				const listed = (await choices(a)).map((c) => c.rows);
				expect(listed, when).toContainEqual(choice.rows);
				// Asked again, it does nothing more.
				ok(await a.store.write(action));
			}
			const count = (await choices(a)).length;
			await a.sync();
			expect((await a.issues()).map((i) => i.kind)).toEqual(
				Array(count).fill("set_aside"),
			);
			expect(await balanceOf(a, w.id.cash), when).toBe("1000");
			const plain = (all: typeof rows) =>
				Object.values(all)
					.filter(({ table }) => table !== "AssetAccount")
					.map((r) => [r.table, r.row.id, r.row.title ?? r.row.name ?? null])
					.sort();
			expect(plain(await a.rows()), when).toEqual(plain(rows));
			// And kept once more after all.
			for (const { id } of await choices(a)) ok(await a.retry(id));
			await agree(w, {}, a, b);
			expect(await titles(b), when).toEqual(["Dinner", "Taxi"]);
			expect(await a.issues()).toEqual([]);
		}
	});

	it("the undo of a kept choice does not take what another phone changed since", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		const { expense } = await make(
			a,
			"expenses.create",
			spend(w, "Taxi", "100"),
		);
		await a.sync();
		await w.restore(backup);
		await a.sync();
		const [choice] = await choices(a);
		const { undo } = ok<{ undo: string }>(await a.retry(choice?.id as string));
		await a.sync();
		const action = {
			...w.action("x", { token: undo }),
			route: ["sync", "undo"],
		};
		ok(await a.store.write(action));
		await b.sync();
		ok(
			await b.do("expenses.update", {
				...spend(w, "Taxi home", "100"),
				id: expense.id,
			}),
		);
		await b.sync();
		await a.sync();
		expect(await a.issues()).toMatchObject([
			{ kind: "refused", error: { code: "changed_since" } },
		]);
		await a.restart();
		expect(await choices(a)).toEqual([]);
		await agree(w, {}, b);
		expect(await titles(b)).toEqual(["Lunch", "Taxi home"]);
		// And a token that is none undoes nothing.
		for (const token of ["", "x", "{}", undo.slice(1)])
			expect(
				await a.store.write({
					...w.action("x", { token }),
					route: ["sync", "undo"],
				}),
			).toMatchObject({ error: { code: "undo_not_valid" } });
	});

	it("a choice listed again by an undo stays listed when the background task syncs before the undo is kept", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const backup = await w.pulled();
		await make(a, "expenses.create", spend(w, "Taxi", "100"));
		await a.sync();
		await w.restore(backup);
		await a.sync();
		const { undo } = ok<{ undo: string }>(
			await a.retry((await choices(a))[0]?.id as string),
		);
		await a.sync();
		const { swap } = a.actions;
		let isTold = false;
		a.actions.swap = async (key, from, to) => {
			if (key.startsWith("action:") && to?.includes("undo") && !isTold) {
				isTold = true;
				const task = await a.second();
				await task.sync();
			}
			return swap(key, from, to);
		};
		const action = w.action("x", { token: undo });
		ok(await a.store.write({ ...action, route: ["sync", "undo"] }));
		expect(isTold).toBe(true);
		a.actions.swap = swap;
		await a.restart();
		expect(await choices(a)).toHaveLength(1);
		for (let n = 0; n < 2; n++) await a.sync();
		expect(await choices(a)).toHaveLength(1);
	});

	it("a choice listed again by an undo stays listed when another phone kept it later", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		await make(a, "expenses.create", spend(w, "Taxi", "100"));
		await a.sync();
		await b.sync();
		await w.restore(backup);
		await a.sync();
		await b.sync();
		const { undo } = ok<{ undo: string }>(
			await a.retry((await choices(a))[0]?.id as string),
		);
		const action = w.action("x", { token: undo });
		ok(await a.store.write({ ...action, route: ["sync", "undo"] }));
		w.wait(3_600_000);
		ok(await b.retry((await choices(b))[0]?.id as string));
		await b.sync();
		// Sent over the rows B kept, whose times are later than the undo.
		for (let n = 0; n < 2; n++) await a.sync();
		expect(await titles(a)).toEqual(["Lunch"]);
		expect(await choices(a)).toHaveLength(1);
		ok(await a.retry((await choices(a))[0]?.id as string));
		await agree(w, {}, a, b);
		expect(await titles(b)).toEqual(["Lunch", "Taxi"]);
	});

	const minute = (n: number) =>
		`2026-12-24T12:${String(n).padStart(2, "0")}:00.000Z`;
	const movement = (w: World, id: string, n: number, more: object) => ({
		table: "BudgetMovement",
		times: { row: minute(n) },
		row: wholeRow("BudgetMovement", {
			id,
			bookId: w.id.book,
			month: 202612,
			toEnvelopeId: w.id.food,
			amount: "5",
			actorUserId: w.userId,
			createdAt: minute(n),
			...more,
		}).row,
	});
	const putRows = (
		w: World,
		rows: { table: string; row: Record<string, unknown> }[],
	) =>
		w.put(
			Object.fromEntries(
				rows.map((r) => [
					recordId(p, w.keys, r.table, String(r.row.id ?? r.row.expenseId)),
					r as never,
				]),
			),
		);

	it("every kept budget movement is asked for, whatever its kind, and a refusal keeps the choice", async () => {
		const kinds = ["ASSIGN", "SET", "MOVE", "COVER", "UNASSIGN", "RESET"];
		const w = await newWorld();
		const [a] = await w.phones(1);
		const backup = await w.pulled();
		await putRows(
			w,
			kinds.map((kind, n) => movement(w, kind, n, { kind, month: 202611 })),
		);
		await a.sync();
		await w.restore(backup);
		await a.sync();
		const all = await choices(a);
		expect(all).toHaveLength(kinds.length);
		for (const choice of all)
			expect(await a.retry(choice.id), choice.rows[0]?.rowId).toMatchObject({
				error: { code: "month_closed" },
			});
		expect(await choices(a)).toHaveLength(kinds.length);
	});

	it("what an income rule moved is kept whole with the record of its run, or left out whole, so no run claims what did not happen", async () => {
		const cases = {
			"still fits": { rows: ["r1", "r2"], run: true },
			"one envelope is archived": { rows: [], run: false },
			"the month has closed": { rows: [], run: false },
			// The person undid it: the rules may not run again.
			"taken back, and closed": { rows: [], run: true },
		};
		for (const [name, expected] of Object.entries(cases)) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const isClosed = name.endsWith("closed");
			const isBack = name.startsWith("taken back");
			if (name === "one envelope is archived") {
				const fun = recordId(p, w.keys, "Envelope", w.id.fun);
				const old = (await a.rows())[fun];
				const row = { ...old?.row, archivedAt: minute(1) };
				await w.put({ [fun]: { ...old, row } as never });
				await a.sync();
			}
			const backup = await w.pulled();
			const { expense } = await make(
				a,
				"expenses.create",
				spend(w, "Pay", "1"),
			);
			await a.sync();
			const { times } = (await a.rows())[
				recordId(p, w.keys, "Expense", expense.id)
			] as unknown as { times: { row: string } };
			const more = {
				kind: "RULE",
				ruleId: "rule",
				batchId: "batch",
				sourceExpenseId: expense.id,
				month: isClosed ? 202611 : 202612,
			};
			const rows = [
				movement(w, "r1", 2, more),
				movement(w, "r2", 3, { ...more, toEnvelopeId: w.id.fun }),
				...(isBack
					? ["r1", "r2"].map((id, n) =>
							movement(w, `undo-${id}`, 4 + n, {
								month: 202611,
								kind: "UNDO",
								revertsId: id,
								batchId: "undo",
							}),
						)
					: []),
				{
					table: "IncomeRuleRun",
					row: {
						expenseId: expense.id,
						bookId: w.id.book,
						batchId: isBack ? null : "batch",
						skipped: isBack,
						record: {},
						fingerprint: "x",
						createdAt: minute(2),
						updatedAt: minute(2),
					},
				},
			];
			await putRows(
				w,
				rows.map((r) => ({ ...r, times })),
			);
			await a.sync();
			await w.restore(backup);
			await a.sync();
			ok(await a.retry((await withTitle(a, "Pay")).id));
			await agree(w, {}, a, b);
			const kept = Object.values(await b.rows());
			const ids = (table: string) =>
				kept.filter((r) => r.table === table).map((r) => r.row);
			expect(
				ids("BudgetMovement")
					.filter((r) => r.kind === "RULE" || r.kind === "UNDO")
					.map((r) => r.id)
					.sort(),
				name,
			).toEqual(expected.rows);
			expect(ids("IncomeRuleRun").length, name).toBe(expected.run ? 1 : 0);
			expect(await titles(b), name).toContain("Pay");
			expect(await a.issues(), name).toEqual([]);
		}
	});

	it("a month's funding is left out of a choice, but never with what the person did to it", async () => {
		const funding = { kind: "PLAN_FUND", batchId: "fund" };
		const undoOf = (id: string) => ({ kind: "UNDO", revertsId: id });
		for (const isBack of [false, true]) {
			const w = await newWorld();
			const [a] = await w.phones(1);
			const backup = await w.pulled();
			const times = { row: minute(1) };
			const rows = [
				movement(w, "by hand", 1, { kind: "ASSIGN" }),
				movement(w, "f1", 2, funding),
				movement(w, "f2", 3, { ...funding, toEnvelopeId: w.id.fun }),
				...(isBack ? [movement(w, "back", 4, undoOf("f2"))] : []),
			];
			await putRows(
				w,
				rows.map((r) => ({ ...r, times })),
			);
			await a.sync();
			await w.restore(backup);
			await a.sync();
			const [choice] = await choices(a);
			expect(choice?.rows).toHaveLength(rows.length);
			const moved = async () =>
				Object.values(await a.rows())
					.filter((r) => r.table === "BudgetMovement")
					.map((r) => String(r.row.id))
					.sort();
			const before = await moved();
			const outcome = await a.retry(choice?.id as string);
			await a.sync();
			if (isBack) {
				expect(outcome).toMatchObject({ error: { code: "make_again" } });
				expect(await choices(a)).toEqual([choice]);
				expect(await moved()).toEqual(before);
			} else {
				ok(outcome);
				expect(await choices(a)).toEqual([]);
				expect(await moved()).toEqual([...before, "by hand"].sort());
			}
		}
	});

	const keepOnly = async (phone: Phone) => {
		const [choice, ...more] = await choices(phone);
		expect(more).toEqual([]);
		return ok<{ undo: string }>(await phone.retry(choice?.id as string));
	};

	it("a row that is there again with other content is not the one that was lost: the choice stays, and Keep writes it as an edit and says what it covers", async () => {
		for (const how of ["sent again", "kept"]) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const backup = await w.pulled();
			const { expense } = await make(
				a,
				"expenses.create",
				spend(w, "Taxi", "36"),
			);
			if (how === "sent again")
				a.faults.writes = async (batch) => {
					a.faults.writes = undefined;
					await w.vault.writes(batch);
					throw new Error("the connection dropped");
				};
			await a.sync();
			await b.sync();
			await make(b, "expenses.update", {
				...spend(w, "Taxi", "50"),
				id: expense.id,
			});
			await b.sync();
			await w.restore(backup);
			await b.sync();
			const listed = await choices(b);
			expect(listed, how).toHaveLength(1);
			await a.sync();
			if (how === "kept") await keepOnly(a);
			await a.sync();
			expect((await row(a, expense.id))?.amount).toBe("36");
			await b.sync();
			expect(await choices(b), how).toEqual(listed);
			await keepOnly(b);
			await b.sync();
			expect(await b.issues(), how).toMatchObject([
				{
					kind: "overwritten",
					clashes: [
						{ kept: "mine", mine: { amount: "50" }, theirs: { amount: "36" } },
					],
				},
			]);
			await agree(w, {}, a, b);
			expect((await row(a, expense.id))?.amount, how).toBe("50");
		}
	});

	it("a choice takes along the parts this phone holds and the server lacks, so half of an expense or a transfer never comes back", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const taxi = await make(a, "expenses.create", spend(w, "Taxi", "100"));
		await a.sync();
		await b.sync();
		const backup = await w.pulled();
		for (const title of ["Taxi home", "Taxi back"]) {
			await make(a, "expenses.update", {
				...spend(w, title, "100"),
				id: taxi.expense.id,
			});
			await a.sync();
		}
		await w.restore(backup);
		await b.sync();
		ok(await b.do("expenses.delete", { params: { id: taxi.expense.id } }));
		await b.sync();
		await a.sync();
		const [choice] = await choices(a);
		expect(tablesOf(choice as Choice)).toEqual(["AccountLeg", "Expense"]);
		await keepOnly(a);
		const fresh = await agree(w, {}, a, b);
		expect(await titles(fresh)).toEqual(["Lunch", "Taxi back"]);
		expect(await balanceOf(fresh, w.id.cash)).toBe("900");
	});

	it("a lone part shows the row it brings back", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const taxi = await make(a, "expenses.create", spend(w, "Taxi", "100"));
		await a.sync();
		await b.sync();
		const [record, leg] = Object.entries(await a.rows()).find(
			([, r]) => r.table === "AccountLeg",
		) as [string, SealedRow];
		const backup = await w.pulled();
		// Written twice more, as an income that is moved in is.
		for (const countedUnits of ["1", "2"]) {
			const times = { row: "2026-12-24T23:00:00.000Z" };
			const next = { ...leg.row, countedUnits };
			await w.put({ [record]: { table: "AccountLeg", row: next, times } });
			await a.sync();
		}
		await w.restore(backup);
		await b.sync();
		ok(await b.do("expenses.delete", { params: { id: taxi.expense.id } }));
		await b.sync();
		await a.sync();
		const [choice] = await choices(a);
		expect(tablesOf(choice as Choice)).toEqual(["AccountLeg", "Expense"]);
	});

	it("a transfer whose other leg nobody here could read before the restore cannot be kept", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		await make(b, "transfers.create", {
			from: w.id.cash,
			to: w.id.bank,
			amount: "100",
		});
		await b.sync();
		const [leg] = Object.entries(await b.rows()).find(
			([, r]) => r.table === "AccountLeg" && r.row.accountId === w.id.bank,
		) as [string, SealedRow];
		await w.backend.damage(leg);
		await a.sync();
		await w.restore(backup);
		await a.sync();
		const [choice] = await choices(a);
		expect(tablesOf(choice as Choice)).toEqual(["AccountLeg", "Transfer"]);
		expect(await a.retry(choice?.id as string)).toMatchObject({
			error: { code: "cannot_keep" },
		});
		expect(await choices(a)).toEqual([choice]);
		for (const id of [w.id.cash, w.id.bank])
			expect(await balanceOf(a, id)).toBe("1000");
		// The phone that made it has it all.
		await b.sync();
		await keepOnly(b);
		const fresh = await agree(w, {}, b);
		expect(await balanceOf(fresh, w.id.bank)).toBe("1100");
	});

	const undoKeep = (w: World, phone: Phone, token: string) =>
		phone.store.write({
			...w.action("x", { token }),
			route: ["sync", "undo"],
		});

	it("the undo of a kept edit does not write over what somebody changed since", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		await make(a, "expenses.update", lunch(w, { amount: "20" }));
		await a.sync();
		await w.restore(backup);
		await a.sync();
		const { undo } = await keepOnly(a);
		await a.sync();
		await b.sync();
		await make(b, "expenses.update", lunch(w, { amount: "30" }));
		await b.sync();
		await a.sync();
		expect(await undoKeep(w, a, undo)).toMatchObject({
			error: { code: "changed_since" },
		});
		await agree(w, {}, a, b);
		expect(await row(a, w.id.lunch)).toMatchObject({ amount: "30" });
		expect(await a.issues()).toEqual([]);
	});

	it("the undo of a kept movement is asked for as the ordinary one it comes to, and refused when the money has moved on", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const backup = await w.pulled();
		const move = (from: string, to: string, id: string) =>
			a.do("budget.move", {
				id,
				fromEnvelopeId: from,
				toEnvelopeId: to,
				amount: "80",
			});
		ok(await move(w.id.food, w.id.fun, "m1"));
		await a.sync();
		await w.restore(backup);
		await a.sync();
		const { undo } = await keepOnly(a);
		await a.sync();
		ok(await move(w.id.fun, w.id.food, "m2"));
		expect(await undoKeep(w, a, undo)).toMatchObject({
			error: { code: "not_enough_left" },
		});
		expect(await a.read("budget.held", { id: w.id.fun })).toBe(0);
		ok(await move(w.id.food, w.id.fun, "m3"));
		const seen = w.movesAsked.length;
		ok(await undoKeep(w, a, undo));
		expect(w.movesAsked.slice(seen)[0]).toMatchObject({
			kind: "MOVE",
			revertsId: null,
			batchId: null,
			month: 202612,
			fromEnvelopeId: w.id.fun,
			toEnvelopeId: w.id.food,
			amount: "80",
		});
		expect(await a.read("budget.held", { id: w.id.fun })).toBe(0);
	});

	it("the undo of a kept movement to or from what is not planned yet is asked for as what it does there", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const backup = await w.pulled();
		const { food, fun } = w.id;
		await putRows(w, [
			movement(w, "in", 1, { kind: "ASSIGN", toEnvelopeId: fun }),
			movement(w, "out", 2, {
				kind: "UNASSIGN",
				fromEnvelopeId: food,
				toEnvelopeId: null,
			}),
		]);
		await a.sync();
		await w.restore(backup);
		await a.sync();
		expect(await choices(a)).toHaveLength(2);
		for (const { id } of await choices(a)) {
			const { undo } = ok<{ undo: string }>(await a.retry(id));
			const seen = w.movesAsked.length;
			ok(await undoKeep(w, a, undo));
			const [{ id: asked, kind, fromEnvelopeId, toEnvelopeId }] =
				w.movesAsked.slice(seen) as [(typeof w.movesAsked)[number]];
			expect([kind, fromEnvelopeId, toEnvelopeId]).toEqual(
				asked === "undo:in" ? ["UNASSIGN", fun, null] : ["ASSIGN", null, food],
			);
		}
	});

	it("a kept choice is undone once: a second undo with its token is refused, also from two openers at the same moment", async () => {
		for (const how of ["in a row", "after a sync", "at once"]) {
			const w = await newWorld();
			const [a] = await w.phones(1);
			const backup = await w.pulled();
			await make(a, "expenses.create", spend(w, "Taxi", "100"));
			await a.sync();
			await w.restore(backup);
			await a.sync();
			const { undo } = await keepOnly(a);
			await a.sync();
			const task = await a.second();
			const by = (store: Phone["store"]) =>
				store.write({
					...w.action("x", { token: undo }),
					route: ["sync", "undo"],
				});
			const first = how === "at once" ? null : await by(a.store);
			if (how === "after a sync") await a.sync();
			const answers = first
				? [first, await by(a.store)]
				: await Promise.all([by(a.store), by(task)]);
			const refused = answers.filter((x) => !x.ok);
			expect(refused, how).toMatchObject([
				{ error: { code: "undo_not_valid" } },
			]);
			for (let n = 0; n < 2; n++) {
				expect(await choices(a), how).toHaveLength(1);
				expect(await balanceOf(a, w.id.cash), how).toBe("1000");
				await a.sync();
			}
			await a.restart();
			expect(await a.issues(), how).toHaveLength(1);
			// Kept once more, that is another one, with an undo of its own.
			const next = await keepOnly(a);
			await a.sync();
			ok(await undoKeep(w, a, next.undo));
			await a.sync();
			expect(await choices(a), how).toHaveLength(1);
			expect(await balanceOf(a, w.id.cash), how).toBe("1000");
		}
	});

	it("what came due and was booked again by another phone after a restore is back, though it was made at another moment", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const backup = await w.pulled();
		const post = { templateId: w.id.rent, due: "2026-12-24" };
		const book = async (phone: Phone) => {
			ok(await phone.do("recurring.post", post));
			await phone.sync();
		};
		await book(a);
		const booked = await titles(a);
		await w.restore(backup);
		await a.sync();
		expect((await choices(a)).length).toBeGreaterThan(0);
		w.wait(60_000);
		await book(await w.fresh());
		await a.sync();
		expect(await a.issues()).toEqual([]);
		expect(await titles(a)).toEqual(booked);
	});

	it("a choice does not take along what the server still has: a lost undo of a movement is a choice by itself", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		await putRows(w, [movement(w, "m1", 1, { kind: "ASSIGN" })]);
		await a.sync();
		const backup = await w.pulled();
		const undone = { kind: "UNDO", revertsId: "m1", toEnvelopeId: null };
		await putRows(w, [
			movement(w, "m2", 2, { ...undone, fromEnvelopeId: w.id.food }),
		]);
		await a.sync();
		await w.restore(backup);
		await a.sync();
		const [choice, ...more] = await choices(a);
		expect(more).toEqual([]);
		expect(choice?.rows.map((r) => r.rowId)).toEqual(["m2"]);
	});

	it("a transfer from before one of its accounts was deleted is kept with the leg it has", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const backup = await w.pulled();
		await make(a, "transfers.create", {
			from: w.id.cash,
			to: w.id.bank,
			amount: "100",
		});
		ok(await a.do("accounts.delete", { id: w.id.bank }));
		await a.sync();
		await w.restore(backup);
		await a.sync();
		const moved = (await choices(a)).find((c) =>
			c.rows.some((r) => r.table === "Transfer"),
		) as Choice;
		ok(await a.store.retry(moved.id, "set_aside"));
		await a.sync();
		expect(await balanceOf(a, w.id.cash)).toBe("900");
	});

	it("a movement that was deleted is deleted again without asking: only the undo of a Keep is asked for", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		await putRows(w, [movement(w, "m1", 1, { kind: "ASSIGN" })]);
		await a.sync();
		const backup = await w.pulled();
		const times = { row: minute(5) };
		await w.put({
			[recordId(p, w.keys, "BudgetMovement", "m1")]: {
				table: "BudgetMovement",
				id: "m1",
				deleted: true,
				times,
			},
		});
		await a.sync();
		await w.restore(backup);
		await a.sync();
		const seen = w.movesAsked.length;
		await keepOnly(a);
		expect(w.movesAsked).toHaveLength(seen);
		await a.sync();
		expect(await row(a, "m1")).toBeUndefined();
	});

	it("a token of a Keep this phone knows nothing of takes no rows out: nobody could list the choice again", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		await make(a, "expenses.create", spend(w, "Taxi", "100"));
		await a.sync();
		await w.restore(backup);
		await a.sync();
		const { undo } = await keepOnly(a);
		await a.sync();
		await b.sync();
		expect(await undoKeep(w, b, undo)).toMatchObject({
			error: { code: "undo_not_valid" },
		});
		expect(await titles(b)).toEqual(["Lunch", "Taxi"]);
	});

	it("a choice found while the vault holds something back takes along the leg that is missing there", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const backup = await w.pulled();
		const { expense } = await make(
			a,
			"expenses.create",
			spend(w, "Taxi", "100"),
		);
		await a.sync();
		await w.restore(backup);
		// Somebody deleted it over there, more than once, long before.
		const record = recordId(p, w.keys, "Expense", expense.id);
		for (const at of ["2026-12-01", "2026-12-02"]) {
			const times = { row: `${at}T00:00:00.000Z` };
			const gone = { table: "Expense", id: expense.id, deleted: true, times };
			await w.put({ [record]: gone });
		}
		const red = recordId(p, w.keys, "Category", w.id.red);
		a.faults.changes = async (q) => {
			const page = await w.vault.changes(q);
			return { ...page, records: page.records.filter((r) => r.id !== red) };
		};
		for (let n = 0; n < 2; n++) await a.sync();
		const taxi = await withTitle(a, "Taxi");
		expect(tablesOf(taxi)).toEqual(["AccountLeg", "Expense"]);
	});
}
