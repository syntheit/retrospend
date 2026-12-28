/**
 * What an account counts once lost entries are kept (src/counted.ts), over every
 * state two of them can be in: what the server has of each, which is kept first,
 * and what was spent since. The figures come from the rule, by hand:
 *
 *   Cash holds 1000 before any entry, and counts `part` that no entry explains.
 *   One: 1000 in, 300 of it counted. Two: 500 in, 200 of it counted.
 *   An entry is in while it is there, and after it was given up while it was
 *   there; a Keep moves its money once more all the same, and the person is asked
 *   about the balance. Its units go in once.
 *   Cash counts the part and the units of what is in or kept, and never more
 *   than it holds. What is spent takes no units. So with both back it counts 500
 *   and the part, whatever became of either. A record that nobody can read and
 *   nobody gave up is asked for in the same way (`isUnknown`).
 */
import { expect, it } from "vitest";
import type { PrismaClient } from "~prisma";
import { copiesOf, entriesOf } from "../src/counted";
import { keepRows } from "../src/keep";
import type { Row } from "../src/keep-tables";
import type { SetAsideRow } from "../src/types";
import { newDeviceDb, wholeRow } from "./fake-db";
import { memoryBackend } from "./memory-vault";
import { newWorld } from "./world";

const AT = "2026-12-24T00:00:00.000Z";
const STATES = [
	"alive",
	"deleted",
	"given up while alive",
	"given up after a deletion",
] as const;
type State = (typeof STATES)[number];
const MONEY = { one: [1000, 300], two: [500, 200] } as const;
type Name = keyof typeof MONEY;
const NAMES = ["one", "two"] as const;
const isIn = (state: State) =>
	state === "alive" || state === "given up while alive";
const isGivenUp = (state: State) => state.startsWith("given up");
const sum = (all: number[]) => all.reduce((a, b) => a + b, 0);

const w = await newWorld(await memoryBackend());
const own = (id: string | undefined) =>
	w.rows.find(({ row }) => row.id === id)?.row as Row;
const leg = (name: Name): Row =>
	wholeRow("AccountLeg", {
		id: name,
		userId: w.userId,
		accountId: w.id.cash,
		expenseId: `pay-${name}`,
		currency: "ARS",
		amount: String(MONEY[name][0]),
		countedUnits: String(MONEY[name][1]),
		source: "INCOME",
		date: AT,
		createdAt: AT,
	}).row;
/** Cash with these entries in it. */
const cashWith = (names: readonly Name[], part: number): Row => ({
	...own(w.id.cash),
	balance: String(1000 + sum(names.map((n) => MONEY[n][0]))),
	countedUnits: String(part + sum(names.map((n) => MONEY[n][1]))),
});

/** What cash holds and counts after each Keep. */
async function run(
	states: Record<Name, State>,
	order: readonly Name[],
	part: number,
	spent: "nothing" | "some" | "all",
	/** The Keeps are taken back the last one first, or as they were made. */
	isLastFirst = true,
	/** What somebody else changed of what cash counts, without an entry. */
	by = 0,
) {
	const inIt = NAMES.filter((n) => isIn(states[n]));
	const there = NAMES.filter((n) => states[n] === "alive");
	const now = cashWith(inIt, part + by);
	const db = newDeviceDb();
	db.load(w.shared);
	const load = (table: string, row: Row) => ({ table, id: "", row });
	db.load([
		load("AssetAccount", now),
		...[...NAMES.map((n) => `pay-${n}`), "shop"].map((id) =>
			load("Expense", { ...own(w.id.lunch), id, categoryId: null }),
		),
		...there.map((n) => load("AccountLeg", leg(n))),
	]);
	const client = db.client as unknown as PrismaClient;
	const legsOf = (names: readonly Name[]) =>
		entriesOf(names.map((n) => ({ table: "AccountLeg", row: leg(n) })));
	const lost = NAMES.filter((n) => !there.includes(n)).map(
		(n): SetAsideRow => ({
			record: n,
			table: "AccountLeg",
			rowId: n,
			change: "added",
			mine: leg(n),
			was: null,
			madeAt: [],
		}),
	);
	const counts = copiesOf(
		lost,
		[],
		lost,
		{ account: () => cashWith(NAMES, part), entries: legsOf(NAMES) },
		{ account: () => now, entries: legsOf(there) },
	);
	if (spent !== "nothing")
		await client.accountLeg.create({
			data: {
				...leg("one"),
				id: "shop",
				expenseId: "shop",
				amount: spent === "some" ? "-40" : `-${now.balance}`,
				countedUnits: "0",
				date: new Date(AT),
				createdAt: new Date(AT),
			} as never,
		});
	const cash = async () => {
		const where = { id: w.id.cash };
		const row = await client.assetAccount.findUniqueOrThrow({ where });
		return [Number(row.balance), Number(row.countedUnits)];
	};
	const seen = [await cash()];
	const undos: (() => Promise<void>)[] = [];
	for (const name of order) {
		const rows = lost.filter((r) => r.rowId === name);
		if (rows.length === 0) continue;
		const checks = {
			isUnknown: (_: string, { id }: Row) =>
				isGivenUp(states[id as Name] ?? "alive"),
			move: async () => ({ ok: true as const, value: null }),
			undoing: { isChosen: () => false, isIncomplete: false },
		};
		const kept = await keepRows(db, { rows, parents: [], counts }, AT, checks);
		expect(kept.outcome.ok).toBe(true);
		seen.push(await cash());
		undos.push(async () => {
			const out = rows.map(
				(r): SetAsideRow => ({
					...r,
					change: "removed",
					mine: null,
					was: r.mine,
				}),
			);
			const token = { rows: out, parents: [], counts: kept.counts ?? [] };
			const undone = await keepRows(db, { ...token, isUndo: true }, AT, checks);
			expect(undone.outcome.ok).toBe(true);
		});
	}
	const back = [];
	for (const undo of isLastFirst ? undos.reverse() : undos) {
		await undo();
		back.push(await cash());
	}
	return { seen, back };
}

/** The same by the rule. */
function byHand(
	states: Record<Name, State>,
	order: readonly Name[],
	part: number,
	spent: "nothing" | "some" | "all",
) {
	const start =
		1000 + sum(NAMES.map((n) => (isIn(states[n]) ? MONEY[n][0] : 0)));
	let balance = start - { nothing: 0, some: 40, all: start }[spent];
	const units = (names: Iterable<Name>) =>
		sum([...names].map((n) => MONEY[n][1]));
	const inIt = NAMES.filter((n) => isIn(states[n]));
	const alive = NAMES.filter((n) => states[n] === "alive");
	const seen = [[balance, Math.min(balance, part + units(inIt))]];
	const kept: Name[] = [];
	for (const name of order) {
		if (states[name] === "alive") continue;
		balance += MONEY[name][0];
		kept.push(name);
		const known = [...alive, ...kept];
		// The one that is in and still without its row, if there is one.
		const other = inIt.find((n) => !known.includes(n));
		let counted = units(other ? [...known, other] : known);
		// The limits of what the account tells of one that was given up: spent
		// empty, nothing of the other one. And when this one is out and the other in,
		// it may as well be the other way round: the larger of the two.
		if (other && isGivenUp(states[name])) {
			if (spent === "all") counted = units(known);
			else if (!isIn(states[name]))
				counted = Math.max(units([name]), units([other]));
		}
		seen.push([balance, Math.min(balance, part + counted)]);
	}
	return seen;
}

it.each(STATES.flatMap((one) => STATES.map((two) => ({ one, two }))))(
	"one is $one, two is $two: kept in any order, whatever was spent since",
	async (states) => {
		for (const part of [0, 50])
			for (const spent of ["nothing", "some", "all"] as const)
				for (const order of [NAMES, [...NAMES].reverse()]) {
					const how = `${order}, part ${part}, ${spent} spent`;
					const hand = byHand(states, order, part, spent);
					const { seen, back } = await run(states, order, part, spent);
					expect(seen, how).toEqual(hand);
					// Each undo leaves what there was before its Keep.
					expect(back, how).toEqual(hand.reverse().slice(1));
					const other = await run(states, order, part, spent, false);
					expect(other.back.at(-1), how).toEqual(back.at(-1));
				}
	},
);

it("in figures: both given up while alive, untouched, is 500 counted all along", async () => {
	const alive = "given up while alive";
	const both = await run({ one: alive, two: alive }, NAMES, 0, "nothing");
	expect(both.seen).toEqual([
		[2500, 500],
		[3500, 500],
		[4000, 500],
	]);
	// Given up after it was deleted: 1000/0, and 300 and 200 come back.
	const gone = "given up after a deletion";
	const none = await run({ one: gone, two: gone }, NAMES, 0, "nothing");
	expect(none.seen).toEqual([
		[1000, 0],
		[2000, 300],
		[2500, 500],
	]);
});

it("in figures: what somebody took of the part since stays taken", async () => {
	// 50 of its own and 200 of two is 250, less 20 is 230, and then 300 of one.
	const states = { one: "given up after a deletion", two: "alive" } as const;
	const { seen } = await run(states, NAMES, 50, "nothing", true, -20);
	expect(seen).toEqual([
		[1500, 230],
		[2500, 530],
	]);
});
