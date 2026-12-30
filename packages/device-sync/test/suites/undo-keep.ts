/**
 * What the undo of a Keep takes out (src/undo-keep.ts): every row the person
 * chose, and of what came along with them only what nothing uses any more.
 * Amounts are worked out by hand, in ARS.
 */
import { expect, it } from "vitest";
import { headId, recordId } from "../../src/records";
import type { Issue, SetAsideRow } from "../../src/types";
import { wholeRow } from "../fake-db";
import { books, makesHead, spend } from "../ledger";
import {
	type NewWorld,
	ok,
	type Phone,
	p,
	type SealedRow,
	type World,
} from "../world";

type Choice = Extract<Issue, { kind: "set_aside" }>;
const choices = async (phone: Phone) =>
	(await phone.issues()).filter((i): i is Choice => i.kind === "set_aside");
const make = async (phone: Phone, route: string, input: object) =>
	ok<{ id: string; expense: { id: string }; undo: string }>(
		await phone.do(route, input),
	);
const valuesOf = ({ mine, was }: SetAsideRow) => mine ?? was ?? {};

/** The choice with a row that has this title or amount, or that is alone in it. */
async function choiceOf(phone: Phone, what: string): Promise<Choice> {
	const all = await choices(phone);
	const found =
		all.find(({ rows }) =>
			rows.some((r) => {
				const { title, fromAmount, id } = valuesOf(r);
				return [title, fromAmount, id].includes(what);
			}),
		) ?? all.find(({ rows }) => rows.length === 1 && rows[0]?.table === what);
	if (!found) throw new Error(`Nothing is set aside of ${what}`);
	return found;
}
/** Keeps it; answers the token of its undo. */
const keep = async (phone: Phone, what: string) =>
	ok<{ undo: string }>(await phone.retry((await choiceOf(phone, what)).id))
		.undo;
/** "ok", or the code of the refusal. */
async function undo(phone: Phone, token: string): Promise<string> {
	const out = await phone.do("sync.undo", { token });
	return out.ok ? "ok" : out.error.code;
}
const tablesOf = ({ rows }: Choice) => rows.map((r) => r.table).sort();

const shown = (phone: Phone) => phone.read<SealedRow[]>("test.ledger");
const rowOn = async (phone: Phone, id: string) =>
	(await shown(phone)).find(({ row }) => row.id === id)?.row;
/** What an account holds, and how much of that the budget counts: "gone" without one. */
async function money(phone: Phone, ...ids: string[]): Promise<string[]> {
	const rows = await Promise.all(ids.map((id) => rowOn(phone, id)));
	return rows.map((r) => (r ? `${r.balance}/${r.countedUnits}` : "gone"));
}
/** Each expense with the name of its category, and every category made in the test. */
async function filed(phone: Phone): Promise<string[]> {
	const rows = await shown(phone);
	const names = new Map(
		rows.flatMap(({ table, row }) =>
			table === "Category" ? [[row.id, String(row.name)] as const] : [],
		),
	);
	const isNew = (name: string) => name !== "red" && name !== "blue";
	return [
		...rows.flatMap(({ table, row }) =>
			table === "Expense" && row.title !== "Lunch"
				? [`${row.title} in ${names.get(row.categoryId) ?? "none"}`]
				: [],
		),
		...[...names.values()].filter(isNew),
	].sort();
}
/** Both phones and a new one show the same, and every balance is what its legs say. */
async function agree(
	w: World,
	opened: Record<string, number>,
	...all: Phone[]
) {
	for (const phone of [...all, ...all]) await phone.sync();
	const fresh = await w.fresh();
	for (const phone of all)
		expect(await phone.rows()).toEqual(await fresh.rows());
	for (const [stored, byLegs] of Object.values(await books(fresh, opened)))
		expect(stored).toBe(byLegs);
	return fresh;
}

const AT = "2026-12-24T11:00:00.000Z";

export function undoKeepSuite(newWorld: NewWorld) {
	const buy = (w: World, phone: Phone, title: string, more: object = {}) =>
		make(phone, "expenses.create", { ...spend(w, title, "10"), ...more });
	/** Rows somebody else's app wrote, as far as this phone knows. */
	const put = (
		w: World,
		...rows: [table: string, row: { id: string; [column: string]: unknown }][]
	) =>
		w.put(
			Object.fromEntries(
				rows.map(([table, row]) => [
					recordId(p, w.keys, table, row.id),
					{ table, row: wholeRow(table, row).row } as never,
				]),
			),
		);

	/** Taxi and Hotel, both in the new category Trips, and a restore that took all three. */
	async function tripsLost() {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		const { id } = await make(a, "categories.create", { name: "Trips" });
		for (const title of ["Taxi", "Hotel"]) {
			await a.sync();
			await buy(w, a, title, { categoryId: id });
		}
		await a.sync();
		await w.restore(backup);
		await a.sync();
		return { w, a, b, id };
	}
	/** An account opened at 0 with two transfers in, of 100 and 40, and a restore that took all three. */
	async function newLost() {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		const { id } = await make(a, "accounts.create", {
			name: "New",
			balance: "0",
		});
		for (const amount of ["100", "40"]) {
			await a.sync();
			const some = { from: w.id.cash, to: id, amount };
			await make(a, "transfers.create", some);
		}
		await a.sync();
		await w.restore(backup);
		await a.sync();
		return { w, a, b, id };
	}

	it.each([
		"stays",
		"is deleted and back",
		"is deleted and back in one upload",
		"is deleted by the other phone and back by a restore",
	])(
		"a category two kept expenses came back with goes with the last of them, whichever is undone first, when it %s meanwhile",
		async (how) => {
			for (const order of [
				["Taxi", "Hotel"],
				["Hotel", "Taxi"],
			] as const) {
				const { w, a, b, id } = await tripsLost();
				const tokens = {
					Taxi: await keep(a, "Taxi"),
					Hotel: await keep(a, "Hotel"),
				};
				await a.sync();
				await a.sync();
				const both = ["Hotel in Trips", "Taxi in Trips", "Trips"];
				expect(await filed(a)).toEqual(both);
				if (how.startsWith("is deleted and")) {
					const gone = await make(a, "categories.delete", { params: { id } });
					if (!how.endsWith("upload")) await a.sync();
					expect(await filed(a)).toEqual(["Hotel in none", "Taxi in none"]);
					await make(a, "categories.undo", { token: gone.undo });
				}
				if (how.endsWith("restore")) {
					const second = await w.pulled();
					await b.sync();
					await make(b, "categories.delete", { params: { id } });
					for (const phone of [b, a]) await phone.sync();
					await w.restore(second);
					for (const phone of [a, b, a]) {
						await phone.sync();
						// The person says that it stays.
						for (const one of await choices(phone)) await phone.discard(one.id);
					}
				}
				await a.sync();
				expect(await filed(a), how).toEqual(both);
				const [first, last] = order;
				expect(await undo(a, tokens[first]), how).toBe("ok");
				await a.sync();
				expect(await filed(a), how).toEqual([`${last} in Trips`, "Trips"]);
				expect(tablesOf(await choiceOf(a, first))).not.toContain("Category");
				expect(await undo(a, tokens[last]), how).toBe("ok");
				await a.sync();
				expect(await filed(await agree(w, {}, a, b)), how).toEqual([]);
				expect(tablesOf(await choiceOf(a, last))).toContain("Category");
				// Both can be kept again, and are as they were.
				for (const title of order) await keep(a, title);
				expect(await filed(await agree(w, {}, a, b)), how).toEqual(both);
				expect(await a.issues()).toEqual([]);
			}
		},
	);

	it.each(["stays", "is deleted by the other phone and back by a restore"])(
		"an account two kept transfers came back with goes with the last of them, whichever is undone first, when it %s meanwhile",
		async (how) => {
			// By hand: cash 1000 less 100 and 40 is 860, and New holds 140.
			for (const [first, last, left] of [
				["100", "40", ["960/0", "40/0"]],
				["40", "100", ["900/0", "100/0"]],
			] as const) {
				const { w, a, b, id } = await newLost();
				const both = { [first]: "", [last]: "" };
				for (const amount of ["100", "40"])
					both[amount] = await keep(a, amount);
				await a.sync();
				expect(await money(a, w.id.cash, id)).toEqual(["860/0", "140/0"]);
				if (how !== "stays") {
					const second = await w.pulled();
					await b.sync();
					await make(b, "accounts.delete", { id });
					for (const phone of [b, a]) await phone.sync();
					// What left cash stays gone: only the entries in New go with it.
					expect(await money(a, w.id.cash, id)).toEqual(["860/0", "gone"]);
					await w.restore(second);
					for (const phone of [a, b, a]) {
						await phone.sync();
						for (const one of await choices(phone)) await phone.discard(one.id);
					}
				}
				expect(await money(a, w.id.cash, id), how).toEqual(["860/0", "140/0"]);
				expect(await undo(a, both[first] as string), how).toBe("ok");
				await a.sync();
				expect(await money(a, w.id.cash, id), how).toEqual(left);
				expect(await undo(a, both[last] as string), how).toBe("ok");
				const fresh = await agree(w, { [id]: 0 }, a, b);
				expect(await money(fresh, w.id.cash, id)).toEqual(["1000/0", "gone"]);
			}
		},
	);

	it("an expense filed under a category since keeps it when the Keep that brought the category is undone, whoever typed it and whenever that is known", async () => {
		for (const who of ["this phone", "the other one", "the other one, later"]) {
			const { w, a, b, id } = await tripsLost();
			const token = await keep(a, "Taxi");
			await a.sync();
			await b.sync();
			const by = who === "this phone" ? a : b;
			await buy(w, by, "Dinner", { categoryId: id });
			if (who === "the other one") {
				await b.sync();
				await a.sync();
			}
			expect(await undo(a, token), who).toBe("ok");
			// Asked before Dinner was known here, and sent after.
			await b.sync();
			await a.sync();
			expect((await a.issues()).map((i) => i.kind)).not.toContain("refused");
			const fresh = await agree(w, {}, a, b);
			expect(await filed(fresh), who).toEqual(["Dinner in Trips", "Trips"]);
			// One listed too many is there already when it is kept again.
			await keep(a, "Taxi");
			expect(await filed(await agree(w, {}, a, b)), who).toEqual([
				"Dinner in Trips",
				"Taxi in Trips",
				"Trips",
			]);
		}
	});

	it("an income rule that matches a category uses it, though no foreign key says so", async () => {
		const { w, a, b, id } = await tripsLost();
		const token = await keep(a, "Taxi");
		await a.sync();
		const rule = {
			id: "refunds",
			bookId: w.id.book,
			envelopeId: w.id.food,
			name: "Refunds",
			matchKind: "CATEGORY",
			matchValue: id,
			action: "FILL",
		};
		await put(w, ["IncomeRule", rule]);
		await a.sync();
		expect(await undo(a, token)).toBe("ok");
		expect(await filed(await agree(w, {}, a, b))).toEqual(["Trips"]);
	});

	it("a list that only sorts or prefills accounts does not hold on to one", async () => {
		const { w, a, b, id } = await newLost();
		const token = await keep(a, "100");
		await a.sync();
		const settings = { order: [w.id.cash, id] };
		const page = { userId: w.userId, page: "WEALTH", settings };
		await put(w, ["UserPageSetting", { id: "wealth", ...page }]);
		await a.sync();
		expect(await undo(a, token)).toBe("ok");
		const fresh = await agree(w, {}, a, b);
		expect(await money(fresh, w.id.cash, id)).toEqual(["1000/0", "gone"]);
	});

	it("a category that came along and is a kept choice of its own stays until that is undone", async () => {
		const { w, a, b } = await tripsLost();
		const taxi = await keep(a, "Taxi");
		const trips = await keep(a, "Category");
		await a.sync();
		expect(await undo(a, taxi)).toBe("ok");
		expect(await filed(await agree(w, {}, a, b))).toEqual(["Trips"]);
		expect(await undo(a, trips)).toBe("ok");
		expect(await filed(await agree(w, {}, a, b))).toEqual([]);
	});

	it("a category that came along stays while a record is missing that may use it, and the undo is done all the same", async () => {
		for (const how of ["unread", "given up"]) {
			const { w, a } = await tripsLost();
			const token = await keep(a, "Taxi");
			await a.sync();
			// One nobody has a copy of: this phone's cache is gone.
			const lost = recordId(p, w.keys, "Expense", w.id.lunch);
			await w.backend.damage(lost);
			await a.wipeCache();
			await a.sync();
			if (how === "given up") {
				await a.discard(lost);
				await a.sync();
			}
			expect(await undo(a, token), how).toBe("ok");
			await a.sync();
			expect(await filed(await w.fresh()), how).toEqual(["Trips"]);
			expect(tablesOf(await choiceOf(a, "Taxi")), how).not.toContain(
				"Category",
			);
		}
	});

	it("an expense that a kept leg brought back goes with it, also while records are missing, and not without it once it was changed (seed 13002198)", async () => {
		for (const how of ["as it was", "changed"]) {
			const w = await newWorld();
			const [a] = await w.phones(1);
			const { expense } = await buy(w, a, "Taxi", { amount: "100" });
			await a.sync();
			// The disk of the server lost the leg, and somebody deletes the expense.
			const leg = Object.entries(await a.rows()).find(
				([, { row }]) => row.expenseId === expense.id,
			)?.[0];
			const lost = [leg, headId(p, w.keys)];
			await w.restore((await w.pulled()).filter((r) => !lost.includes(r.id)));
			await makesHead(w, a);
			const lunch = recordId(p, w.keys, "Expense", w.id.lunch);
			await w.backend.damage(lunch);
			await a.wipeCache();
			await a.sync();
			await make(a, "expenses.delete", { params: { id: expense.id } });
			await a.sync();
			expect(await filed(a)).toEqual([]);
			const before = await money(a, w.id.cash);
			const token = await keep(a, "AccountLeg");
			await a.sync();
			expect(await filed(a)).toEqual(["Taxi in none"]);
			if (how === "changed") {
				await make(a, "expenses.update", {
					id: expense.id,
					title: "Cab",
					amount: "100",
					currency: "ARS",
					date: "2026-12-24",
				});
				expect(await undo(a, token)).toBe("changed_since");
				expect(await filed(a)).toEqual(["Cab in none"]);
				continue;
			}
			expect(await undo(a, token)).toBe("ok");
			await a.sync();
			expect(await filed(a)).toEqual([]);
			expect(await money(a, w.id.cash)).toEqual(before);
			expect(tablesOf(await choiceOf(a, expense.id))).toEqual([
				"AccountLeg",
				"Expense",
			]);
		}
	});

	it("a day's balance that a kept change writes anew is what the person chose, and is listed once after the undo (seed 13100037)", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const none = await w.pulled();
		const { undo: typed } = await make(a, "accounts.updateBalance", {
			id: w.id.cash,
			balance: "1072",
		});
		await a.sync();
		const day = await w.pulled();
		await make(a, "accounts.undoBalance", { token: typed });
		await a.sync();
		await w.restore(day);
		await a.sync();
		const [choice] = await choices(a);
		const of = ({ rows }: Choice) =>
			rows.map((r) => `${r.change} ${r.table} ${r.brought ?? ""}`).sort();
		const two = ["edited AssetSnapshot ", "removed AccountLeg "];
		expect(of(choice as Choice)).toEqual(two);
		// Then the server has nothing of that day at all.
		await w.restore(none);
		await a.sync();
		const { undo: token } = ok<{ undo: string }>(
			await a.retry(choice?.id as string),
		);
		await a.sync();
		const days = async () =>
			(await shown(a)).filter(({ table }) => table === "AssetSnapshot").length;
		expect(await days()).toBe(1);
		expect(await undo(a, token)).toBe("ok");
		expect(await days()).toBe(0);
		expect((await choices(a)).map(of)).toContainEqual(two);
	});

	it("the undo of a kept new name leaves the category to the Keep that brought it", async () => {
		const { w, a, b, id } = await tripsLost();
		await keep(a, "Taxi");
		await a.sync();
		const old = await w.pulled();
		await make(a, "categories.update", { id, name: "Travel" });
		await a.sync();
		await w.restore(old);
		await a.sync();
		const renamed = (await choices(a)).find(({ rows }) =>
			rows.some((r) => r.table === "Category" && r.change === "edited"),
		);
		const { undo: token } = ok<{ undo: string }>(
			await a.retry(renamed?.id as string),
		);
		await a.sync();
		expect(await filed(a)).toEqual(["Taxi in Travel", "Travel"]);
		expect(await undo(a, token)).toBe("ok");
		expect(await filed(await agree(w, {}, a, b))).toEqual([
			"Taxi in Trips",
			"Trips",
		]);
	});

	it("a choice that files under a category and renames it gives the name back with its undo, when an earlier Keep brought the category", async () => {
		const { w, a, b, id } = await tripsLost();
		await keep(a, "Taxi");
		await a.sync();
		const old = await w.pulled();
		// One action: the category has a new name, and Dinner is in it.
		const at = "2026-12-24T18:00:00.000Z";
		const lunch = w.rows.find((r) => r.row.id === w.id.lunch)?.row;
		const trips = await rowOn(a, id);
		const of = (table: string, row: object, more: object = {}) =>
			({ table, times: { row: at, ...more }, row }) as never;
		const dinner = { ...lunch, id: "dinner", title: "Dinner", categoryId: id };
		await w.put({
			[recordId(p, w.keys, "Category", id)]: of(
				"Category",
				{ ...trips, name: "Travel" },
				{ name: at },
			),
			[recordId(p, w.keys, "Expense", "dinner")]: of("Expense", dinner),
		});
		await a.sync();
		await w.restore(old);
		await a.sync();
		const choice = await choiceOf(a, "Dinner");
		expect(choice.rows.map((r) => `${r.change} ${r.table}`).sort()).toEqual([
			"added Expense",
			"edited Category",
		]);
		const token = await keep(a, "Dinner");
		await a.sync();
		expect(await filed(a)).toEqual([
			"Dinner in Travel",
			"Taxi in Travel",
			"Travel",
		]);
		expect(await undo(a, token)).toBe("ok");
		expect(await filed(await agree(w, {}, a, b))).toEqual([
			"Taxi in Trips",
			"Trips",
		]);
	});

	it("a category that came along and was renamed since stays under its new name, and the undo is done all the same", async () => {
		const { w, a, b, id } = await tripsLost();
		const token = await keep(a, "Taxi");
		await a.sync();
		await make(a, "categories.update", { id, name: "Travel" });
		await a.sync();
		expect(await undo(a, token)).toBe("ok");
		expect(await filed(await agree(w, {}, a, b))).toEqual(["Travel"]);
	});

	it("the undo of a kept category or account that something uses by now is refused, changes nothing, and works once that is gone", async () => {
		const { w, a, b, id } = await tripsLost();
		const trips = await keep(a, "Category");
		await a.sync();
		const { expense } = await buy(w, a, "Dinner", { categoryId: id });
		const before = await shown(a);
		expect(await undo(a, trips)).toBe("still_used");
		expect(await shown(a)).toEqual(before);
		expect(await choices(a)).toHaveLength(2);
		// Nor when that is only known by the time it is sent.
		await make(a, "expenses.delete", { params: { id: expense.id } });
		await a.sync();
		await b.sync();
		await buy(w, b, "Supper", { categoryId: id });
		expect(await undo(a, trips)).toBe("ok");
		await b.sync();
		await a.sync();
		expect(await a.issues()).toContainEqual(
			expect.objectContaining({
				kind: "refused",
				error: { code: "still_used", status: 409 },
			}),
		);
		expect(await filed(await agree(w, {}, a, b))).toEqual([
			"Supper in Trips",
			"Trips",
		]);
	});

	it("the undo takes out nothing by the time it is sent that was not listed when the person asked", async () => {
		const { w, a, b, id } = await tripsLost();
		const token = await keep(a, "Taxi");
		await a.sync();
		const dinner = await buy(w, a, "Dinner", { categoryId: id });
		await a.sync();
		await b.sync();
		expect(await undo(a, token)).toBe("ok");
		expect(tablesOf(await choiceOf(a, "Taxi"))).not.toContain("Category");
		// Nothing uses the category any more when it is sent.
		await make(b, "expenses.delete", { params: { id: dinner.expense.id } });
		await b.sync();
		await a.sync();
		expect(await filed(await agree(w, {}, a, b))).toEqual(["Trips"]);
		expect(tablesOf(await choiceOf(a, "Taxi"))).not.toContain("Category");
	});

	it("the undo of a Keep whose row somebody changed since is refused, and changes nothing", async () => {
		const { w, a, b, id } = await tripsLost();
		const token = await keep(a, "Taxi");
		await a.sync();
		const taxi = (await shown(a)).find(({ row }) => row.title === "Taxi")?.row;
		await make(a, "expenses.update", {
			id: taxi?.id,
			title: "Cab",
			amount: "10",
			currency: "ARS",
			date: "2026-12-24",
			categoryId: id,
		});
		await a.sync();
		expect(await undo(a, token)).toBe("changed_since");
		expect(await filed(await agree(w, {}, a, b))).toEqual([
			"Cab in Trips",
			"Trips",
		]);
	});

	it("an undo that was refused when it was sent and is tried again lists what it takes out then", async () => {
		const { w, a, b, id } = await newLost();
		const token = await keep(a, "100");
		await a.sync();
		const snack = await buy(w, a, "Snack", { accountId: id, amount: "5" });
		expect(await undo(a, token)).toBe("ok");
		// By then something uses the transfer itself.
		const kept = JSON.parse(token) as { rows: SetAsideRow[] };
		const row = kept.rows.find((r) => r.table === "Transfer");
		const use = {
			id: "moved in",
			bookId: w.id.book,
			direction: "TO_WEALTH",
			transferId: row?.rowId,
			date: "2026-12-24",
			amount: "100",
			actorUserId: w.userId,
			createdAt: "2026-12-24T10:00:00.000Z",
		};
		await put(w, ["WealthTransfer", use]);
		await a.sync();
		const [refused] = (await a.issues()).filter((i) => i.kind === "refused");
		expect(refused).toMatchObject({ error: { code: "still_used" } });
		expect(await money(a, w.id.cash, id)).toEqual(["900/0", "95/0"]);
		// Neither that nor the snack is there any more.
		await w.put({
			[recordId(p, w.keys, "WealthTransfer", use.id)]: {
				table: "WealthTransfer",
				id: use.id,
				deleted: true,
				times: {},
			},
		});
		const { id: gone } = snack.expense;
		await make(a, "expenses.delete", { params: { id: gone } });
		await a.sync();
		ok(await a.retry(refused?.id as string));
		const fresh = await agree(w, {}, a, b);
		expect(await money(fresh, w.id.cash, id)).toEqual(["1000/0", "gone"]);
		expect(tablesOf(await choiceOf(a, "100"))).toContain("AssetAccount");
	});

	it("a row that came along and is back by itself is left as it is by the next Keep", async () => {
		const { w, a, b, id } = await tripsLost();
		expect(await undo(a, await keep(a, "Taxi"))).toBe("ok");
		await a.sync();
		// The other phone brought it back, and gave it another name.
		const row = { id, userId: w.userId, name: "Travel", color: "blue" };
		await put(w, ["Category", row]);
		await a.sync();
		await keep(a, "Taxi");
		expect(await filed(await agree(w, {}, a, b))).toEqual([
			"Taxi in Travel",
			"Travel",
		]);
	});

	it("an account that is listed with its transfer again is brought along by the next Keep as by the first, so its undo is not refused for it", async () => {
		const { w, a, b, id } = await newLost();
		expect(await undo(a, await keep(a, "100"))).toBe("ok");
		const again = await choiceOf(a, "100");
		expect(again.rows.map((r) => [r.table, r.brought ?? false])).toContainEqual(
			["AssetAccount", true],
		);
		const token = await keep(a, "100");
		await a.sync();
		await buy(w, a, "Snack", { accountId: id, amount: "5" });
		await a.sync();
		// By hand: New 0 + 100 - 5, and without the 100 again it is 5 short.
		expect(await money(a, w.id.cash, id)).toEqual(["900/0", "95/0"]);
		expect(await undo(a, token)).toBe("ok");
		const fresh = await agree(w, { [id]: 0 }, a, b);
		expect(await money(fresh, w.id.cash, id)).toEqual(["1000/0", "-5/0"]);
	});

	it("a listed choice whose own rows are back is gone from the list, whatever became of the account it came with", async () => {
		const { w, a, b, id } = await newLost();
		const token = await keep(a, "100");
		await a.sync();
		const there = await w.pulled();
		expect(await undo(a, token)).toBe("ok");
		await a.sync();
		expect((await choiceOf(a, "100")).rows).toHaveLength(4);
		// The other phone has it all, and gives the account another name.
		await w.restore(there);
		await b.sync();
		await make(b, "accounts.update", { id, name: "Jar" });
		await b.sync();
		await a.sync();
		for (const one of await choices(a))
			if (one.rows.every((r) => r.change === "removed"))
				await a.discard(one.id);
		await a.sync();
		const left = (await choices(a)).flatMap(({ rows }) => rows.map(valuesOf));
		expect(left.map((r) => r.fromAmount)).not.toContain("100");
		expect((await rowOn(a, id))?.name).toBe("Jar");
	});

	it("a row that an earlier Keep brought is not the next one's once somebody deleted it and wanted it back, or that Keep was undone", async () => {
		for (const how of ["wanted back", "undone", "undone unsent"]) {
			const { w, a, b, id } = await tripsLost();
			const taxi = await keep(a, "Taxi");
			if (how !== "undone unsent") await a.sync();
			let dinner = "";
			if (how === "wanted back") {
				const gone = await make(a, "categories.delete", { params: { id } });
				await a.sync();
				await make(a, "categories.undo", { token: gone.undo });
				await a.sync();
			} else {
				const typed = await buy(w, a, "Dinner", { categoryId: id });
				dinner = typed.expense.id;
				expect(await undo(a, taxi)).toBe("ok");
			}
			const hotel = await keep(a, "Hotel");
			if (dinner) await make(a, "expenses.delete", { params: { id: dinner } });
			else expect(await undo(a, taxi)).toBe("ok");
			await a.sync();
			expect(await undo(a, hotel), how).toBe("ok");
			expect(await filed(await agree(w, {}, a, b)), how).toEqual(["Trips"]);
		}
	});

	it("an expense that an earlier Keep put in goes whole with the undo of the next one, also when that had to change it (seed 13001308)", async () => {
		// By hand: cash 1000, less 10 for the taxi, and 1000 again without it.
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const before = await w.pulled();
		const { id } = await make(a, "categories.create", { name: "Trips" });
		await a.sync();
		await buy(w, a, "Taxi", { categoryId: id });
		await a.sync();
		await w.restore(before);
		await a.sync();
		await keep(a, "Taxi");
		await a.sync();
		const there = await w.pulled();
		// The same is lost once more, and is back but for the category.
		await w.restore(before);
		await a.sync();
		await w.restore(there);
		await b.sync();
		await make(b, "categories.delete", { params: { id } });
		await b.sync();
		await a.sync();
		expect(await filed(a)).toEqual(["Taxi in none"]);
		const token = await keep(a, "Taxi");
		await a.sync();
		expect(await filed(a)).toEqual(["Taxi in Trips", "Trips"]);
		expect(await money(a, w.id.cash)).toEqual(["990/0"]);
		expect(await undo(a, token)).toBe("ok");
		const fresh = await agree(w, {}, a, b);
		expect(await filed(fresh)).toEqual([]);
		expect(await money(fresh, w.id.cash)).toEqual(["1000/0"]);
	});

	it("a category that another phone's Keep brought is not taken out by the undo of this one's", async () => {
		const { w, a, b, id } = await tripsLost();
		// The other phone never had them, and gets the category by itself.
		await b.sync();
		await put(w, [
			"Category",
			{ id, userId: w.userId, name: "Trips", color: "blue" },
		]);
		await a.sync();
		const token = await keep(a, "Taxi");
		await a.sync();
		expect(await undo(a, token)).toBe("ok");
		expect(await filed(await agree(w, {}, a, b))).toEqual(["Trips"]);
	});

	/**
	 * Two transfers from cash to the bank, 12 and 33, that belong together. A
	 * restore takes both, and a second one, which A has not heard of, brings the 12
	 * back. A keeps them, `kept`, and takes that back, before or after it was sent.
	 */
	async function halfIsBack(how: "never kept" | "sent" | "not sent") {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const none = await w.pulled();
		const both = { from: w.id.cash, to: w.id.bank };
		const at = w.tick();
		const move = async (amount: string) =>
			ok(await a.do("transfers.create", { ...both, amount }, { at }));
		await move("12");
		await a.sync();
		const half = await w.pulled();
		await move("33");
		await a.sync();
		await w.restore(none);
		await a.sync();
		expect((await choiceOf(a, "12")).rows).toHaveLength(6);
		expect(await money(a, w.id.cash, w.id.bank)).toEqual(["1000/0", "1000/0"]);
		await w.restore(half);
		if (how !== "never kept") {
			const token = await keep(a, "12");
			// By hand: 12 and 33 are 45.
			const kept = ["955/0", "1045/0"];
			expect(await money(a, w.id.cash, w.id.bank)).toEqual(kept);
			if (how === "sent") await a.sync();
			expect(await money(a, w.id.cash, w.id.bank)).toEqual(kept);
			expect(await undo(a, token)).toBe("ok");
		}
		for (let n = 0; n < 2; n++) await a.sync();
		return { w, a };
	}

	it("a row that a restore brought back before the Keep was sent is not the Keep's: its undo leaves all as if nothing had been kept (seed 22000902)", async () => {
		for (const how of ["never kept", "sent", "not sent"] as const) {
			for (const last of ["keep", "discard"] as const) {
				const { w, a } = await halfIsBack(how);
				const holds = () => money(a, w.id.cash, w.id.bank);
				// The 12 is the server's: 1000 less 12. Both are still listed, as one choice.
				expect(await holds(), how).toEqual(["988/0", "1012/0"]);
				const [choice, ...more] = await choices(a);
				expect([choice?.rows.length, more.length], how).toEqual([6, 0]);
				if (last === "keep") await keep(a, "12");
				else await a.discard(choice?.id as string);
				await a.sync();
				// The 12 is in there once, whatever the person says of the choice.
				expect(await holds(), `${how}, ${last}`).toEqual(
					last === "keep" ? ["955/0", "1045/0"] : ["988/0", "1012/0"],
				);
				expect(await a.issues()).toEqual([]);
				await agree(w, {}, a);
			}
		}
	});

	it("an undo whose choice somebody deleted by the time it is sent is done, and leaves what came along", async () => {
		const { w, a, b } = await tripsLost();
		const token = await keep(a, "Taxi");
		await a.sync();
		await b.sync();
		expect(await undo(a, token)).toBe("ok");
		const taxi = (await shown(b)).find(({ row }) => row.title === "Taxi")?.row;
		await make(b, "expenses.delete", { params: { id: taxi?.id } });
		await b.sync();
		// It hears of that, and its own upload does not get out: it shows no less.
		await buy(w, a, "Bus");
		a.faults.writes = async () => {
			throw new Error("offline");
		};
		await a.sync();
		expect(await filed(a)).toEqual(["Bus in none", "Trips"]);
		a.faults.writes = undefined;
		await a.sync();
		expect((await a.issues()).map((i) => i.kind)).not.toContain("refused");
		expect(await filed(await agree(w, {}, a, b))).toEqual([
			"Bus in none",
			"Trips",
		]);
	});

	it("such an undo is done also when a budget came along, with what the app made of it since", async () => {
		const { w, a, b, bookId, left } = await budgetLost();
		const token = await keep(a, "money");
		await a.sync();
		const value = { bookId, key: "a figure", minor: "1", createdAt: AT };
		await w.put({
			[recordId(
				p,
				w.keys,
				"BudgetRowValue",
				JSON.stringify([bookId, "a figure"]),
			)]: {
				table: "BudgetRowValue",
				row: wholeRow("BudgetRowValue", { id: "a figure", ...value }).row,
			} as never,
		});
		await a.sync();
		expect(await undo(a, token)).toBe("ok");
		// By then somebody took the money back themselves.
		await w.put({
			[recordId(p, w.keys, "BudgetMovement", "money")]: {
				table: "BudgetMovement",
				id: "money",
				deleted: true,
				times: { row: AT },
			},
		});
		await a.sync();
		expect((await a.issues()).map((i) => i.kind)).not.toContain("refused");
		expect(await left(await agree(w, {}, a, b))).toEqual([
			"trip",
			"group",
			"jar",
		]);
	});

	it("a row that came along is listed as it is when it goes, not as it was when it was lost", async () => {
		const { w, a, b, id } = await tripsLost();
		const taxi = await keep(a, "Taxi");
		await a.sync();
		await make(a, "categories.update", { id, name: "Travel" });
		await a.sync();
		const hotel = await keep(a, "Hotel");
		await a.sync();
		expect(await undo(a, taxi)).toBe("ok");
		expect(await undo(a, hotel)).toBe("ok");
		expect(await filed(await agree(w, {}, a, b))).toEqual([]);
		await keep(a, "Hotel");
		expect(await filed(await agree(w, {}, a, b))).toEqual([
			"Hotel in Travel",
			"Travel",
		]);
	});

	it("an account that came along with its balance in question asks again when it is brought back after an undo", async () => {
		const { w, a, id } = await newLost();
		const token = await keep(a, "100");
		await a.sync();
		const record = recordId(p, w.keys, "AssetAccount", id);
		const now = (await a.rows())[record] as SealedRow;
		await w.put({ [record]: { ...now, check: true } as never });
		await a.sync();
		const asked = async () =>
			(await a.issues()).flatMap((i) =>
				i.kind === "check_balance" ? [i.account.id] : [],
			);
		expect(await asked()).toEqual([id]);
		expect(await undo(a, token)).toBe("ok");
		await a.sync();
		expect(await asked()).toEqual([]);
		await keep(a, "100");
		await a.sync();
		expect(await asked()).toEqual([id]);
	});

	it("a recurring expense that came back with one it booked goes with that, and stays while another one names it", async () => {
		for (const isUsed of [false, true]) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const backup = await w.pulled();
			const stamp = "2026-12-24T10:00:00.000Z";
			const stamps = { createdAt: stamp, updatedAt: stamp };
			const gym = {
				id: "gym",
				userId: w.userId,
				name: "Gym",
				amount: "50",
				currency: "ARS",
				frequency: "MONTHLY",
				nextDueDate: "2027-01-24T00:00:00.000Z",
				...stamps,
			};
			const lunch = w.rows.find((r) => r.row.id === w.id.lunch)?.row;
			const booked = (id: string) => ({
				...lunch,
				id,
				title: id,
				recurringTemplateId: "gym",
				...stamps,
			});
			await put(
				w,
				["RecurringTemplate", gym],
				["Expense", booked("november")],
				["Expense", booked("december")],
			);
			await a.sync();
			await w.restore(backup);
			await a.sync();
			const token = await keep(a, "december");
			if (isUsed) await keep(a, "november");
			await a.sync();
			expect(await rowOn(a, "gym")).toMatchObject({ name: "Gym" });
			expect(await undo(a, token)).toBe("ok");
			const fresh = await agree(w, {}, a, b);
			const left = (await shown(fresh)).map(({ row }) => row.id);
			expect(left.includes("december")).toBe(false);
			expect(left.includes("gym")).toBe(isUsed);
			expect(left.includes("november")).toBe(isUsed);
		}
	});

	/** A second budget with an envelope that each names the other, in a group that does so too, and money in it: all lost, each a choice of its own. */
	async function budgetLost() {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		const at = "2026-12-24T10:00:00.000Z";
		const stamps = { sortOrder: 0, createdAt: at, updatedAt: at };
		const { row: mine } = w.rows.find((r) => r.row.id === w.id.book) as never;
		const bookId = "trip";
		await put(
			w,
			[
				"BudgetBook",
				{
					...(mine as object),
					id: bookId,
					isPersonal: false,
					defaultEnvelopeId: "jar",
				},
			],
			[
				"EnvelopeGroup",
				{
					id: "group",
					bookId,
					name: "Group",
					mainEnvelopeId: "jar",
					...stamps,
				},
			],
			[
				"Envelope",
				{
					id: "jar",
					bookId,
					groupId: "group",
					name: "Jar",
					...stamps,
				},
			],
			[
				"BudgetMovement",
				{
					id: "money",
					bookId,
					month: 202612,
					toEnvelopeId: "jar",
					amount: "100",
					kind: "ASSIGN",
					actorUserId: w.userId,
					createdAt: at,
				},
			],
		);
		await a.sync();
		await w.restore(backup);
		await a.sync();
		const left = async (phone: Phone) => {
			const ids = (await shown(phone)).map(({ row }) => row.id);
			return ["trip", "group", "jar", "money"].filter((id) => ids.includes(id));
		};
		return { w, a, b, bookId, left };
	}

	it("rows that came along and name each other go together", async () => {
		const { w, a, b, left } = await budgetLost();
		const token = await keep(a, "money");
		await a.sync();
		expect(await left(a)).toEqual(["trip", "group", "jar", "money"]);
		expect(await undo(a, token)).toBe("ok");
		expect(await left(await agree(w, {}, a, b))).toEqual([]);
		await keep(a, "money");
		const fresh = await agree(w, {}, a, b);
		expect(await left(fresh)).toEqual(["trip", "group", "jar", "money"]);
		expect(await rowOn(fresh, "trip")).toMatchObject({
			defaultEnvelopeId: "jar",
		});
	});

	it("a lost budget can be kept, though it and its main envelope name each other", async () => {
		const { w, a, b, left } = await budgetLost();
		const own = (await choices(a)).find(({ rows }) =>
			rows.some((r) => r.table === "BudgetBook"),
		);
		ok(await a.retry(own?.id as string));
		const fresh = await agree(w, {}, a, b);
		expect(await left(fresh)).toEqual(["trip", "group", "jar"]);
		expect(await rowOn(fresh, "trip")).toMatchObject({
			defaultEnvelopeId: "jar",
		});
		expect(await rowOn(fresh, "group")).toMatchObject({
			mainEnvelopeId: "jar",
		});
		expect(await rowOn(fresh, "jar")).toMatchObject({ groupId: "group" });
	});

	it("one that stays keeps the ones it names, and they the next", async () => {
		const { w, a, b, bookId, left } = await budgetLost();
		const token = await keep(a, "money");
		await a.sync();
		// A second envelope in the group: that needs the group, its main envelope and the budget.
		const at = "2026-12-24T11:00:00.000Z";
		const more = { bookId, groupId: "group", name: "More", sortOrder: 1 };
		await put(w, [
			"Envelope",
			{ id: "more", ...more, createdAt: at, updatedAt: at } as never,
		]);
		await a.sync();
		expect(await undo(a, token)).toBe("ok");
		expect(await left(await agree(w, {}, a, b))).toEqual([
			"trip",
			"group",
			"jar",
		]);
	});

	it("what the app makes again by itself holds on to nothing", async () => {
		const { w, a, b, bookId, left } = await budgetLost();
		const token = await keep(a, "money");
		await a.sync();
		const key = "a figure";
		const value = {
			bookId,
			key,
			minor: "1",
			createdAt: "2026-12-24T11:00:00.000Z",
		};
		await w.put({
			[recordId(p, w.keys, "BudgetRowValue", JSON.stringify([bookId, key]))]: {
				table: "BudgetRowValue",
				row: wholeRow("BudgetRowValue", { id: key, ...value }).row,
			} as never,
		});
		await a.sync();
		expect(await undo(a, token)).toBe("ok");
		expect(await left(await agree(w, {}, a, b))).toEqual([]);
	});

	it("a kept change of category brings the category, and its undo files the expense as before and takes the category out", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const { expense } = await buy(w, a, "Taxi", { categoryId: w.id.red });
		await a.sync();
		const backup = await w.pulled();
		const { id } = await make(a, "categories.create", { name: "Trips" });
		await a.sync();
		await make(a, "expenses.update", {
			id: expense.id,
			title: "Taxi",
			amount: "10",
			currency: "ARS",
			date: "2026-12-24",
			categoryId: id,
		});
		await a.sync();
		await w.restore(backup);
		await a.sync();
		const token = await keep(a, "Taxi");
		await a.sync();
		expect(await filed(a)).toEqual(["Taxi in Trips", "Trips"]);
		expect(await undo(a, token)).toBe("ok");
		expect(await filed(await agree(w, {}, a, b))).toEqual(["Taxi in red"]);
	});

	it("a Keep is not done because somebody else put in what it brought along: what it is about goes too (seed 13002585)", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		const { id } = await make(a, "categories.create", { name: "Trips" });
		await a.sync();
		await make(a, "expenses.update", {
			id: w.id.lunch,
			title: "Lunch",
			amount: "12.5",
			currency: "ARS",
			date: "2026-12-23",
			categoryId: id,
		});
		await a.sync();
		await b.sync();
		await w.restore(backup);
		await b.sync();
		await a.sync();
		// A keeps the change of Lunch, which brings Trips. Before that is sent, B
		// keeps Trips by itself.
		const token = await keep(a, "Lunch");
		await keep(b, "Category");
		await b.sync();
		await a.sync();
		const fresh = await w.fresh();
		expect(await rowOn(fresh, w.id.lunch)).toMatchObject({ categoryId: id });
		// And the undo of it is no more done because Trips is there.
		expect(await undo(a, token)).toBe("ok");
		await a.sync();
		expect(await rowOn(await w.fresh(), w.id.lunch)).toMatchObject({
			categoryId: null,
		});
	});

	it("nor is the undo of a kept deletion done because the account is there again, while its transfer does not name it", async () => {
		// By hand: cash 1000 less 100 is 900, and New opened at 0 holds the 100.
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const { id } = await make(a, "accounts.create", {
			name: "New",
			balance: "0",
		});
		const some = { from: w.id.cash, to: id, amount: "100" };
		const transfer = await make(a, "transfers.create", some);
		await a.sync();
		const there = await a.rows();
		const backup = await w.pulled();
		await make(a, "accounts.delete", { id });
		await a.sync();
		await w.restore(backup);
		await a.sync();
		const [gone] = await choices(a);
		const { undo: token } = ok<{ undo: string }>(
			await a.retry(gone?.id as string),
		);
		await a.sync();
		expect(await money(a, w.id.cash, id)).toEqual(["900/0", "gone"]);
		expect(await undo(a, token)).toBe("ok");
		// Before that is sent somebody puts the account and its leg back, no more.
		const back = Object.entries(there).filter(
			([, { row }]) => row.id === id || row.accountId === id,
		);
		expect(back).toHaveLength(2);
		await w.put(Object.fromEntries(back) as never);
		await a.sync();
		// It is told as refused, and not as done with half of it.
		expect(await a.issues()).toMatchObject([
			{ kind: "refused", error: { code: "changed_since" } },
		]);
		const fresh = await agree(w, { [id]: 0 }, a, b);
		expect(await money(fresh, w.id.cash, id)).toEqual(["900/0", "100/0"]);
		expect(await rowOn(fresh, transfer.id)).toMatchObject({
			toAccountId: null,
		});
	});

	it("a kept change of category that was made with the category itself is undone whole", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		await make(a, "expenses.update", {
			id: w.id.lunch,
			title: "Lunch",
			amount: "12.5",
			currency: "ARS",
			date: "2026-12-23",
			categoryId: w.id.red,
		});
		await a.sync();
		const backup = await w.pulled();
		// One action: the category, and Lunch moved into it.
		const at = "2026-12-24T18:00:00.000Z";
		const lunch = await rowOn(a, w.id.lunch);
		const trips = { id: "trips", userId: w.userId, name: "Trips" };
		const of = (table: string, row: object, more: object = {}) =>
			({ table, times: { row: at, ...more }, row }) as never;
		await w.put({
			[recordId(p, w.keys, "Category", "trips")]: of(
				"Category",
				wholeRow("Category", { ...trips, color: "blue" }).row,
			),
			[recordId(p, w.keys, "Expense", w.id.lunch)]: of(
				"Expense",
				{ ...lunch, categoryId: "trips" },
				{ categoryId: at },
			),
		});
		await a.sync();
		await w.restore(backup);
		await a.sync();
		expect(tablesOf(await choiceOf(a, "Lunch"))).toEqual([
			"Category",
			"Expense",
		]);
		const token = await keep(a, "Lunch");
		await a.sync();
		expect(await rowOn(a, w.id.lunch)).toMatchObject({ categoryId: "trips" });
		expect(await undo(a, token)).toBe("ok");
		const fresh = await agree(w, {}, a, b);
		expect(await rowOn(fresh, w.id.lunch)).toMatchObject({
			categoryId: w.id.red,
		});
		expect(await filed(fresh)).toEqual([]);
	});

	it("an undo that is refused by the time it is sent, after it took a row out, has moved no money and is listed as refused", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		// One action that renamed Lunch and bought a taxi.
		const at = "2026-12-24T10:00:00.000Z";
		const lunch = w.rows.find((r) => r.row.id === w.id.lunch)?.row;
		const cash = w.rows.find((r) => r.row.id === w.id.cash)?.row;
		const leg = wholeRow("AccountLeg", {
			id: "fare",
			userId: w.userId,
			accountId: w.id.cash,
			expenseId: "taxi",
			currency: "ARS",
			amount: "-100",
			source: "INCOME",
			countedUnits: "0",
			date: at,
			createdAt: at,
		}).row;
		const times = { row: at, title: at };
		const of = (table: string, row: object) => ({ table, times, row }) as never;
		await w.put({
			[recordId(p, w.keys, "Expense", w.id.lunch)]: of("Expense", {
				...lunch,
				title: "Dinner",
			}),
			[recordId(p, w.keys, "Expense", "taxi")]: of("Expense", {
				...lunch,
				id: "taxi",
				title: "Taxi",
				amount: "100",
			}),
			[recordId(p, w.keys, "AccountLeg", "fare")]: of("AccountLeg", leg),
			[recordId(p, w.keys, "AssetAccount", w.id.cash)]: of("AssetAccount", {
				...cash,
				balance: "900",
			}),
		});
		await a.sync();
		await w.restore(backup);
		await a.sync();
		expect(tablesOf(await choiceOf(a, "Taxi"))).toEqual([
			"AccountLeg",
			"Expense",
			"Expense",
		]);
		const token = await keep(a, "Taxi");
		await a.sync();
		await b.sync();
		expect(await money(b, w.id.cash)).toEqual(["900/0"]);
		expect(await undo(a, token)).toBe("ok");
		await make(b, "expenses.update", {
			id: w.id.lunch,
			title: "Supper",
			amount: "12.5",
			currency: "ARS",
			date: "2026-12-23",
		});
		await b.sync();
		await a.sync();
		expect(await a.issues()).toMatchObject([
			{ kind: "refused", error: { code: "changed_since" } },
		]);
		const fresh = await agree(w, {}, a, b);
		expect(await money(fresh, w.id.cash)).toEqual(["900/0"]);
		expect(await filed(fresh)).toEqual(["Supper in none", "Taxi in none"]);
	});

	it("a transfer that is kept over its own given up record moves no units a second time, whatever was spent since (seed 12800034)", async () => {
		// By hand: cash 1000 with 300 counted, less 9 of which 5 were counted, is
		// 991/295, and the bank 1009/5. What is spent since takes no units.
		for (const spent of [0, 40]) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const cash = recordId(p, w.keys, "AssetAccount", w.id.cash);
			const row = w.rows.find((r) => r.row.id === w.id.cash)?.row;
			const counts = { ...row, countedUnits: "300" };
			await w.put({ [cash]: { table: "AssetAccount", row: counts } as never });
			await a.sync();
			const some = { from: w.id.cash, to: w.id.bank, amount: "9" };
			const made = await make(a, "transfers.create", { ...some, counted: "5" });
			await a.sync();
			const all = async (phone: Phone) => money(phone, w.id.cash, w.id.bank);
			expect(await all(a)).toEqual(["991/295", "1009/5"]);
			// Of the transfer only its legs can be read after a restore.
			await w.restore(await w.pulled());
			const record = recordId(p, w.keys, "Transfer", made.id);
			await w.backend.damage(record);
			const other = await w.fresh();
			await other.discard(record);
			await other.sync();
			await a.sync();
			const amount = String(spent);
			if (spent > 0) await buy(w, a, "Shoes", { amount });
			await a.sync();
			const left = [`${991 - spent}/295`, "1009/5"];
			expect(await all(a)).toEqual(left);
			await keep(a, "9");
			expect(await all(a), amount).toEqual(left);
			expect(await all(await agree(w, {}, a, b)), amount).toEqual(left);
		}
	});

	it("a leg that is kept over its own given up record counts its units once, also when its deletion was what nobody could read, and the undo gives back what there was", async () => {
		// By hand: 1000 came into cash with 300 of it counted: 2000/300. When only the
		// leg was lost its money is in: the balance moves once more with it, which is
		// asked about. When it was deleted first cash is back at 1000/0.
		for (const isDeleted of [false, true])
			for (const spent of [0, 40]) {
				const w = await newWorld();
				const [a, b] = await w.phones(2);
				const row = w.rows.find((r) => r.row.id === w.id.cash)?.row;
				const counts = { ...row, balance: "2000", countedUnits: "300" };
				const at = "2026-12-20T00:00:00.000Z";
				const pay = { accountId: w.id.cash, expenseId: w.id.lunch };
				const leg = wholeRow("AccountLeg", {
					id: "income",
					userId: w.userId,
					...pay,
					currency: "ARS",
					amount: "1000",
					countedUnits: "300",
					source: "INCOME",
					date: at,
					createdAt: at,
				}).row;
				const record = recordId(p, w.keys, "AccountLeg", "income");
				await w.put({
					[record]: { table: "AccountLeg", times: { row: at }, row: leg },
					[recordId(p, w.keys, "AssetAccount", w.id.cash)]: {
						table: "AssetAccount",
						row: counts,
					},
				} as never);
				await a.sync();
				await b.sync();
				if (isDeleted) {
					const params = { id: w.id.lunch };
					await make(b, "expenses.delete", { params });
					await b.sync();
					expect(await money(b, w.id.cash)).toEqual(["1000/0"]);
				}
				await w.restore(await w.pulled());
				await w.backend.damage(record);
				const other = await w.fresh();
				await other.discard(record);
				await other.sync();
				await a.sync();
				if (spent > 0) await buy(w, a, "Shoes", { amount: String(spent) });
				await a.sync();
				const how = `${isDeleted ? "deleted" : "lost"}, ${spent} spent`;
				const before = `${(isDeleted ? 1000 : 2000) - spent}/${isDeleted ? 0 : 300}`;
				const after = `${(isDeleted ? 2000 : 3000) - spent}/300`;
				expect(await money(a, w.id.cash), how).toEqual([before]);
				const token = await keep(a, "income");
				expect(await money(a, w.id.cash), how).toEqual([after]);
				await a.sync();
				expect(await money(await w.fresh(), w.id.cash), how).toEqual([after]);
				expect(await undo(a, token), how).toBe("ok");
				expect(await money(a, w.id.cash), how).toEqual([before]);
				await a.sync();
				const fresh = await w.fresh();
				expect(await money(fresh, w.id.cash), how).toEqual([before]);
			}
	});

	it("an account that stays counts the units its entries say, whichever of three kept choices brought it (150 with 100 counted)", async () => {
		// By hand: cash 1000 with 300 counted; New opened at 0, 100 in with all of it
		// counted, 90 spent, 50 in with none counted: 60, and never more counted than
		// it holds after the 90, so 10. Without the 90 it holds 150, and counts the 100.
		const names = ["100", "Shoes", "50"];
		for (const order of [
			[0, 1, 2],
			[0, 2, 1],
			[1, 0, 2],
			[1, 2, 0],
			[2, 0, 1],
			[2, 1, 0],
		]) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const cash = w.rows.find((r) => r.row.id === w.id.cash)?.row;
			const counts = { ...cash, countedUnits: "300" };
			await w.put({
				[recordId(p, w.keys, "AssetAccount", w.id.cash)]: {
					table: "AssetAccount",
					row: counts,
				} as never,
			});
			await a.sync();
			const backup = await w.pulled();
			const { id } = await make(a, "accounts.create", {
				name: "New",
				balance: "0",
			});
			await a.sync();
			const from = { from: w.id.cash, to: id };
			await make(a, "transfers.create", {
				...from,
				amount: "100",
				counted: "100",
			});
			await a.sync();
			await buy(w, a, "Shoes", { accountId: id, amount: "90" });
			await a.sync();
			await make(a, "transfers.create", {
				...from,
				from: w.id.bank,
				amount: "50",
			});
			await a.sync();
			expect(await money(a, w.id.cash, id)).toEqual(["900/200", "60/10"]);
			await w.restore(backup);
			await a.sync();
			let shoes = "";
			for (const n of order) {
				const token = await keep(a, names[n] as string);
				if (n === 1) shoes = token;
				await a.sync();
			}
			const at = String(order);
			expect(await money(a, w.id.cash, id), at).toEqual(["900/200", "60/10"]);
			expect(await undo(a, shoes), at).toBe("ok");
			expect(await money(a, w.id.cash, id), at).toEqual(["900/200", "150/100"]);
			const fresh = await agree(w, { [id]: 0 }, a, b);
			expect(await money(fresh, w.id.cash, id), at).toEqual([
				"900/200",
				"150/100",
			]);
		}
	});

	const stamps = { createdAt: AT, updatedAt: AT };
	const envelope = (
		w: World,
		id: string,
		more: object = {},
	): [string, { id: string }] => {
		const own = { bookId: w.id.book, name: id, sortOrder: 5 };
		return ["Envelope", { id, ...own, ...stamps, ...more }];
	};
	const there = async (phone: Phone, ...ids: string[]) => {
		const all = (await shown(phone)).map(({ row }) => row.id);
		return ids.filter((id) => all.includes(id));
	};

	it("an envelope and the movement its limit made are taken back in any order, though the copy for the limit's own undo names the movement", async () => {
		for (const order of [
			["gym", "fund"],
			["fund", "gym"],
		] as const)
			for (const first of [0, 1] as const) {
				const w = await newWorld();
				const [a] = await w.phones(1);
				const backup = await w.pulled();
				const limitUndo = {
					previousTarget: { targetAmount: null },
					leftover: null,
					month: 202612,
					scope: "FROM_NOW_ON",
					movementId: "fund",
				};
				const fund = {
					id: "fund",
					bookId: w.id.book,
					month: 202612,
					toEnvelopeId: "gym",
					amount: "100",
					kind: "ASSIGN",
					actorUserId: w.userId,
					createdAt: AT,
				};
				await put(w, envelope(w, "gym", { limitUndo }), [
					"BudgetMovement",
					fund,
				]);
				await a.sync();
				await w.restore(backup);
				await a.sync();
				const tokens: string[] = [];
				for (const id of order) tokens.push(await keep(a, id));
				const [one, other] = [tokens[first], tokens[1 - first]] as string[];
				const how = `${order} ${first}`;
				expect(await there(a, "gym", "fund"), how).toHaveLength(2);
				// The movement's money needs its envelope, so that one waits for it.
				const isEnvelopeFirst = order[first] === "gym";
				expect(await undo(a, one as string), how).toBe(
					isEnvelopeFirst ? "still_used" : "ok",
				);
				expect(await undo(a, other as string), how).toBe("ok");
				if (isEnvelopeFirst) expect(await undo(a, one as string)).toBe("ok");
				const fresh = await agree(w, {}, a);
				expect(await there(fresh, "gym", "fund"), how).toEqual([]);
			}
	});

	it("no copy for the app's own undo of a step holds on to a kept row", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const book = w.rows.find((r) => r.row.id === w.id.book)?.row as {
			id: string;
		};
		const loan = { name: "Loan", balance: "500", type: "LIABILITY_LOAN" };
		const copies: [string, string, [string, { id: string }][]][] = [
			[
				"payoff",
				"AssetAccount",
				[
					[
						"PayoffPlan",
						{
							id: "plan",
							bookId: w.id.book,
							strategy: "SNOWBALL",
							extraMonthly: "0",
							undo: { plan: { customOrder: ["ID"] }, target: null },
							...stamps,
						} as { id: string },
					],
				],
			],
			[
				"style",
				"Envelope",
				[
					[
						"BudgetBook",
						{
							...book,
							styleUndo: {
								previous: { rules: [{ envelopeId: "ID", rule: "CARRY" }] },
								adjustmentId: null,
							},
						} as { id: string },
					],
				],
			],
			[
				"log",
				"Envelope",
				[
					[
						"EnvelopeChange",
						{
							id: "log",
							bookId: w.id.book,
							envelopeId: "ID",
							kind: "UPDATE",
							before: {},
							actorUserId: w.userId,
							createdAt: AT,
						} as { id: string },
					],
				],
			],
		];
		for (const [what, table, rows] of copies) {
			const backup = await w.pulled();
			let id = `new-${what}`;
			if (table === "Envelope") await put(w, envelope(w, id));
			else id = (await make(a, "accounts.create", loan)).id;
			await a.sync();
			await w.restore(backup);
			await a.sync();
			const token = await keep(a, id);
			await a.sync();
			const text = JSON.stringify(rows).replaceAll('"ID"', JSON.stringify(id));
			await put(w, ...(JSON.parse(text) as typeof rows));
			await a.sync();
			expect(await undo(a, token), what).toBe("ok");
			await a.sync();
			expect(await there(await w.fresh(), id), what).toEqual([]);
			await a.discard((await choiceOf(a, id)).id);
		}
	});

	it("rows that name each other are one choice, by however many rows between them, and go and come as one", async () => {
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const backup = await w.pulled();
		const trip = { ownerUserId: w.userId, createdById: w.userId };
		const book = w.rows.find((r) => r.row.id === w.id.book)?.row;
		// A budget, its default envelope, the group that is in, and its main one.
		const ring = ["trip", "daily", "group", "jar"];
		const of = { bookId: "trip" };
		const group = {
			id: "group",
			...of,
			name: "Group",
			mainEnvelopeId: "jar",
			sortOrder: 0,
			...stamps,
		};
		await put(
			w,
			[
				"BudgetBook",
				{
					...book,
					...trip,
					id: "trip",
					isPersonal: false,
					defaultEnvelopeId: "daily",
					...stamps,
				},
			],
			envelope(w, "daily", { ...of, groupId: "group" }),
			["EnvelopeGroup", group],
			envelope(w, "jar", of),
			// These name the ring, and nothing in it names them: one alone, and two
			// that name each other.
			envelope(w, "alone", { ...of, groupId: "group" }),
			[
				"EnvelopeGroup",
				{ ...group, id: "second", mainEnvelopeId: "car" } as { id: string },
			],
			envelope(w, "car", { ...of, groupId: "second" }),
		);
		await a.sync();
		await w.restore(backup);
		await a.sync();
		expect((await choices(a)).map(({ rows }) => rows.length).sort()).toEqual([
			1, 2, 4,
		]);
		const token = await keep(a, "jar");
		await a.sync();
		await b.sync();
		expect(await there(b, ...ring, "alone", "car")).toEqual(ring);
		expect(await undo(a, token)).toBe("ok");
		expect(await there(await agree(w, {}, a, b), ...ring)).toEqual([]);
		await keep(a, "group");
		expect(await there(await agree(w, {}, a, b), ...ring)).toEqual(ring);
	});

	it("envelopes whose leftovers go to one another are kept and undone, whichever comes first", async () => {
		const to = (id: string) => ({
			leftoverRule: "SWEEP",
			leftoverSweepToId: id,
		});
		const at = (time: string) => ({ times: { row: time } });
		for (const jar of [{}, to("daily")])
			for (const ids of [
				["daily", "jar"],
				["jar", "daily"],
			]) {
				const w = await newWorld();
				const [a, b] = await w.phones(2);
				const backup = await w.pulled();
				const all: Record<string, object> = { daily: to("jar"), jar };
				// One action made both, as the set-up of a budget does.
				await w.put(
					Object.fromEntries(
						ids.map((id) => [
							recordId(p, w.keys, "Envelope", id),
							{
								table: "Envelope",
								row: wholeRow(...envelope(w, id, all[id])).row,
								...at(AT),
							} as never,
						]),
					),
				);
				await a.sync();
				await w.restore(backup);
				await a.sync();
				const how = `${ids} ${JSON.stringify(jar)}`;
				const token = await keep(a, "daily");
				await a.sync();
				for (const id of ids)
					expect(await rowOn(a, id), how).toMatchObject(all[id] as object);
				expect(await undo(a, token), how).toBe("ok");
				expect(await there(await agree(w, {}, a, b), ...ids), how).toEqual([]);
				await keep(a, "jar");
				const fresh = await agree(w, {}, a, b);
				for (const id of ids)
					expect(await rowOn(fresh, id), how).toMatchObject(all[id] as object);
			}
	});

	it("a new name of a group and one of its main envelope are two choices: both rows are there", async () => {
		const w = await newWorld();
		const [a] = await w.phones(1);
		const group = {
			id: "group",
			bookId: w.id.book,
			name: "Group",
			mainEnvelopeId: "jar",
			sortOrder: 0,
			...stamps,
		};
		await put(
			w,
			["EnvelopeGroup", group],
			envelope(w, "jar", { groupId: "group" }),
		);
		await a.sync();
		const backup = await w.pulled();
		await make(a, "budget.name", { id: "jar", name: "Food" });
		await make(a, "budget.nameGroup", { id: "group", name: "Needs" });
		await a.sync();
		await w.restore(backup);
		await a.sync();
		expect((await choices(a)).map(tablesOf).sort()).toEqual([
			["Envelope"],
			["EnvelopeGroup"],
		]);
	});

	it("the old and the new leg of an entry that was deleted and taken back are one choice, so it never ends without one (seed 9300463)", async () => {
		// By hand: cash 1000 less 100 for the taxi, whatever is chosen.
		for (const chooses of ["keep", "drop", "undo"]) {
			const w = await newWorld();
			const [a, b] = await w.phones(2);
			const { expense } = await buy(w, a, "Taxi", { amount: "100" });
			await a.sync();
			const backup = await w.pulled();
			const params = { id: expense.id };
			const { undo: token } = await make(a, "expenses.delete", { params });
			await a.sync();
			w.wait(60_000);
			await make(a, "expenses.undo", { token });
			await a.sync();
			await w.restore(backup);
			await a.sync();
			const [choice, ...more] = await choices(a);
			expect(more, chooses).toEqual([]);
			expect(choice?.rows.map((r) => r.change).sort()).toEqual([
				"added",
				"removed",
			]);
			if (chooses === "drop") await a.discard(`${choice?.id}`);
			else {
				const out = await a.retry(`${choice?.id}`);
				const { undo: back } = ok<{ undo: string }>(out);
				if (chooses === "undo") expect(await undo(a, back)).toBe("ok");
			}
			const fresh = await agree(w, {}, a, b);
			expect(await money(fresh, w.id.cash), chooses).toEqual(["900/0"]);
			expect(await filed(fresh), chooses).toEqual(["Taxi in none"]);
		}
	});

	it("the undo of a kept leg takes its expense out also when somebody deleted that before either was sent", async () => {
		// By hand: cash 1000, and 900 with the taxi of 100.
		const w = await newWorld();
		const [a, b] = await w.phones(2);
		const cash = recordId(p, w.keys, "AssetAccount", w.id.cash);
		const old = (await w.pulled()).filter((r) => r.id === cash);
		const { expense } = await buy(w, a, "Taxi", { amount: "100" });
		await a.sync();
		const leg = Object.entries(await a.rows()).find(
			([, { row }]) => row.expenseId === expense.id,
		)?.[0];
		// The disk of the server lost the leg, and has the account of before it.
		const lost = [leg, cash, headId(p, w.keys)];
		const left = (await w.pulled()).filter((r) => !lost.includes(r.id));
		await w.restore([...left, ...old]);
		await makesHead(w, a);
		const token = await keep(a, "AccountLeg");
		expect(await undo(a, token)).toBe("ok");
		await b.sync();
		ok(await b.do("expenses.delete", { params: { id: expense.id } }));
		await b.sync();
		let fresh = await agree(w, {}, a, b);
		expect(await there(fresh, expense.id)).toEqual([]);
		expect(await money(fresh, w.id.cash)).toEqual(["1000/0"]);
		// It is listed, and the next Keep brings both.
		await keep(a, "AccountLeg");
		fresh = await agree(w, {}, a, b);
		expect(await there(fresh, expense.id)).toEqual([expense.id]);
		expect(await money(fresh, w.id.cash)).toEqual(["900/0"]);
	});
}
