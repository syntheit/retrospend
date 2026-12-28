// The units of an account that the budget counts already, when a Keep or the
// undo of one changes what is in the account.
//
// The rule: an account counts a part that no entry explains plus the units its
// entries say, never more than it holds, and that part is the phone's when the
// account holds just what it held there, and the server's in between.
//
// The database moves the units entry by entry and holds them to the balance
// after each, so the order would show in them. Here the whole is added up once,
// when all rows of a choice are in or out. The part is what was typed or lost to
// a low balance on the way: it is below zero where money that was counted left.
//
// An account may count an entry whose row is not there. By what became of its
// record:
//
//   alive, and its row is there     counted
//   deleted                         not: that took its units out again
//   given up while it was there     counted: only the entry was lost
//   given up after it was deleted   not
//   read by nobody, not given up    counted, or not
//
// Of the last three the record does not say which, but the account does: what it
// counts beyond the phone's part and the entries that are there is of entries
// without a row. One that is kept takes over that much of it, up to its own
// units, and only the rest is counted anew. So with all of them back the account
// counts what they say, once, in whatever order. Until then it may count less:
// with one of each kind nobody can tell which is which, and an account that was
// spent empty says nothing.
import {
	type AssetType,
	cappedCounted,
} from "@retrospend/domain/accounts/places";
import { type Decimal, dec } from "@retrospend/domain/precise-decimal";
import type { FullRow, RowChange, SetAsideRow } from "./types";

type Row = FullRow["row"];
const ZERO = dec(0);
const num = (value: unknown): Decimal => dec(String(value ?? 0));

/** What a choice knows of an account that its entries are in, as text. */
export interface CountedCopy {
	account: string;
	/** What no entry explains, on the phone that has the choice. */
	part: string;
	/** The same on the server when the loss was found. Of an account that was gone, what was typed: what a low balance took comes back with the last of its entries. */
	server: string;
	/** What the account held on the phone, and the units its entries said. */
	balance: string;
	units: string;
	/** For the undo of a Keep: the units its entries took over, which the account counted without them. */
	tookOver?: string;
}

/** The tables whose rows say what they moved in an account. */
const ENTRIES: readonly string[] = ["AccountLeg", "Transfer"];
/** The entries of each account: its legs, and the transfers from it and to it. */
export interface Entries {
	legs: ReadonlyMap<string, readonly Row[]>;
	transfers: ReadonlyMap<string, readonly Row[]>;
}
export function entriesOf(
	rows: Iterable<{ table: unknown; row: Row }>,
): Entries {
	const legs = new Map<string, Row[]>();
	const transfers = new Map<string, Row[]>();
	const add = (to: Map<string, Row[]>, id: unknown, row: Row) => {
		if (typeof id !== "string") return;
		const known = to.get(id);
		if (known) known.push(row);
		else to.set(id, [row]);
	};
	for (const { table, row } of rows) {
		if (table === "AccountLeg") add(legs, row.accountId, row);
		if (table !== "Transfer") continue;
		add(transfers, row.fromAccountId, row);
		add(transfers, row.toAccountId, row);
	}
	return { legs, transfers };
}

/** The units these entries brought the account, less what they took. */
export function unitsIn(account: string, { legs, transfers }: Entries) {
	let units = ZERO;
	for (const leg of legs.get(account) ?? [])
		units = units.plus(num(leg.countedUnits));
	for (const row of transfers.get(account) ?? []) {
		if (row.fromAccountId === account)
			units = units.minus(num(row.countedFromUnits));
		if (row.toAccountId === account)
			units = units.plus(num(row.countedToUnits));
	}
	return units;
}

/** What the account counts by the rule. */
function countedBy(part: Decimal, units: Decimal, account: Row): Decimal {
	const counted = part.plus(units);
	return cappedCounted(
		account.type as AssetType,
		counted.isNegative() ? ZERO : counted,
		num(account.balance),
	);
}

/**
 * Money moved in with no income behind it counted units on the account itself,
 * and its row does not say how many, so it is never kept.
 */
export const isBlind = ({
	table,
	mine,
	was,
}: Pick<SetAsideRow, "table" | "mine" | "was">): boolean => {
	const row = mine ?? was;
	return table === "WealthTransfer" && !!row?.countOnly && !row.sourceExpenseId;
};

/** The accounts a row's entry is in. */
const accountsIn = (table: string, row: Row | null): unknown[] =>
	table === "AccountLeg"
		? [row?.accountId]
		: table === "Transfer"
			? [row?.fromAccountId, row?.toAccountId]
			: [];

/** What a phone and the server know of each account that this choice names, or whose entries it moves. */
export function copiesOf(
	choice: readonly SetAsideRow[],
	parents: readonly FullRow[],
	/** All that was lost with it. */
	lost: readonly SetAsideRow[],
	mine: { account(id: string): Row | undefined; entries: Entries },
	server: { account(id: string): Row | undefined; entries: Entries },
): CountedCopy[] {
	const ids = new Set<unknown>(
		choice.flatMap((row) => [
			...accountsIn(row.table, row.mine),
			...accountsIn(row.table, row.was),
		]),
	);
	for (const { table, id } of parents)
		if (table === "AssetAccount") ids.add(id);
	return [...ids].flatMap((account): CountedCopy[] => {
		if (typeof account !== "string") return [];
		const [had, has] = [mine.account(account), server.account(account)];
		if (!had) return [];
		const units = unitsIn(account, mine.entries);
		const own = num(had.countedUnits).minus(units);
		const theirs =
			has && num(has.countedUnits).minus(unitsIn(account, server.entries));
		// What such a move counted is in the phone's part, and does not come back.
		const isApart = lost.some(
			(row) =>
				isBlind(row) && (row.mine ?? row.was)?.assetAccountId === account,
		);
		return [
			{
				account,
				part: (isApart && theirs ? theirs : own).toFixed(),
				server: (theirs ?? typedIn(own)).toFixed(),
				balance: num(had.balance).toFixed(),
				units: units.toFixed(),
			},
		];
	});
}

const typedIn = (part: Decimal) => (part.isNegative() ? ZERO : part);

/** The database, as far as this asks it. */
interface Ledger {
	find(table: "AssetAccount", key: Row): Promise<Row | null>;
	all(
		table: "AccountLeg" | "Transfer",
		where: Record<string, unknown>,
	): Promise<Row[]>;
	write(
		table: "AssetAccount",
		row: Row,
		columns: readonly string[],
		at: string,
	): Promise<unknown>;
}

/** What is known of an account that is counted by `part` here and on the server. */
const copyOf = (
	account: string,
	part: Decimal,
	row: Row,
	units: Decimal,
): CountedCopy => ({
	account,
	part: part.toFixed(),
	server: part.toFixed(),
	balance: num(row.balance).toFixed(),
	units: units.toFixed(),
});

/** Of what an account counts beyond the part and the entries it had, what these units explain: never more than there is. */
function takenOver(beyond: Decimal, units: Decimal): Decimal {
	if (beyond.isZero() || beyond.isNegative() !== units.isNegative())
		return ZERO;
	return beyond.abs().lt(units.abs()) ? beyond : units;
}

/**
 * Counts each account again whose entries these changes moved, or that they
 * wrote anew. Answers what the undo of them has to know of the accounts.
 * `isOver`: nobody can say what became of the record of this new entry.
 */
export async function countAgain(
	ledger: Ledger,
	changes: readonly RowChange[],
	copies: readonly CountedCopy[],
	at: string,
	isOver: (change: RowChange) => boolean,
): Promise<CountedCopy[]> {
	const side = (which: "before" | "after", of: readonly RowChange[]) =>
		entriesOf(
			of.flatMap((change) => {
				const row = change[which];
				return row ? [{ table: change.table, row }] : [];
			}),
		);
	const [out, into] = [side("before", changes), side("after", changes)];
	const isEntry = ({ table, before }: RowChange) =>
		ENTRIES.includes(table) && !before;
	const lost = side(
		"after",
		changes.filter((c) => isEntry(c) && isOver(c)),
	);
	const accounts = new Map(
		changes.flatMap((change) => {
			const row = change.before ?? change.after;
			return change.table === "AssetAccount" && row
				? [[String(row.id), change] as const]
				: [];
		}),
	);
	const ids = new Set(
		[out, into].flatMap((e) => [...e.legs.keys(), ...e.transfers.keys()]),
	);
	for (const [id, { before, after }] of accounts)
		if (!before || !after) ids.add(id);

	const undo: CountedCopy[] = [];
	for (const id of ids) {
		const now = await ledger.find("AssetAccount", { id });
		const was = accounts.has(id) ? (accounts.get(id)?.before ?? null) : now;
		const legs = await ledger.all("AccountLeg", {
			accountId: id,
			countedUnits: { gt: 0 },
		});
		const transfers = await ledger.all("Transfer", {
			OR: [{ fromAccountId: id }, { toAccountId: id }],
		});
		const units = unitsIn(id, {
			legs: new Map([[id, legs]]),
			transfers: new Map([[id, transfers]]),
		});
		const had = units.minus(unitsIn(id, into)).plus(unitsIn(id, out));
		const copy = copies.find(({ account }) => account === id);
		const partIn = (account: Row | null, of: Decimal) => {
			const isAsThere =
				num(account?.balance).eq(num(copy?.balance)) && of.eq(num(copy?.units));
			return num(isAsThere ? copy?.part : copy?.server);
		};
		const mended = unitsIn(id, lost);
		const isMended = !mended.isZero();
		let part = partIn(now, units);
		if (was) {
			// The server's part has what those without a row count.
			let before = isMended ? num(copy?.part) : partIn(was, had);
			const is = num(was.countedUnits);
			// Somebody changed since what no entry explains: that stays.
			const isOther = !copy || !countedBy(before, had, was).eq(is);
			if (isOther) before = part = is.minus(had);
			if (isMended && now) {
				const took = takenOver(before.minus(num(copy?.part)), mended);
				part = before.minus(took);
				const tookOver = took.toFixed();
				undo.push({ ...copyOf(id, part, now, units), tookOver });
			} else {
				part = part.plus(num(copy?.tookOver));
				undo.push(
					copy && now && !isOther ? copy : copyOf(id, before, was, had),
				);
			}
		} else if (now) {
			// It may stay when this is undone, as another choice uses it by then: what
			// no entry explains is then as little a surprise as after any other Keep.
			undo.push(copy ?? copyOf(id, part, now, units));
		}
		if (!now) continue;
		const counted = countedBy(part, units, now);
		if (counted.eq(num(now.countedUnits))) continue;
		const next = { ...now, countedUnits: counted.toFixed() };
		await ledger.write("AssetAccount", next, ["countedUnits"], at);
	}
	return undo;
}
