// What a phone had and a restored server does not. The server's rows are the
// confirmed ones from then on; what is lost from them is set aside in the
// durable store, in choices the person keeps or discards (keep.ts):
//
// - Only what somebody did is listed. A balance follows from its legs, so it is
//   never carried over from this phone's old copy, and a kept leg moves it.
// - Rows that belong together are one choice: what one action wrote, and a row
//   with the ones that are part of it (an expense or a transfer and its legs).
// - A choice carries a copy of every row it names, so it can be kept when its
//   account or category is gone too.
import {
	SEALED_COLUMNS,
	type SealedColumns,
} from "@retrospend/api-contract/protection-inventory";
import { canonicalJson, type Json } from "@retrospend/crypto";
import {
	type AccountLegSource,
	applyLegs,
	type Leg,
	type LegAccount,
	type LegChange,
} from "@retrospend/domain/accounts/apply-legs";
import { rowIdOfFrozenKey } from "@retrospend/domain/envelope/valuer";
import { dec } from "@retrospend/domain/precise-decimal";
import type { CountedCopy, Entries } from "./counted";
import { follows, LEG_MOVES } from "./derived";
import { deletedAt, ROW, type Times, timeOf } from "./edits";
import { mendedIn } from "./mended";
import { inRings, MADE_AGAIN, namedBy, nameOf } from "./namers";
import { isGivenUp, type Payload, placeOf } from "./records";
import type { FullRow, SetAsideRow } from "./types";

type Row = FullRow["row"];

export interface Aside {
	id: string;
	/** When the loss was found. */
	at: string;
	/** Nothing was restored: a period ended without it, here or before this phone went on in the next one. */
	ended?: true;
	/** Kept once, and listed again by the undo of that, whose key is its id. */
	undone?: true;
	rows: SetAsideRow[];
	/** Copies of the rows these name, for one that is gone when they are kept. An account's is as it was before its legs. */
	parents: FullRow[];
	/** What there is to know of the units each account it touches counts; none from before there was a rule (counted.ts). */
	counts?: CountedCopy[];
	/** The accounts among them whose balance was in question (mend.ts): the question comes back with them. */
	asks?: string[];
}

/** Rows that stand by themselves: one that only names such a row is not part of it. */
const STANDS_ALONE: readonly string[] = [
	"User",
	"AssetAccount",
	"Category",
	"BudgetBook",
	"EnvelopeGroup",
	"Envelope",
	"RecurringTemplate",
	"ExchangeRate",
];

const sameValue = (a: unknown, b: unknown) =>
	canonicalJson((a ?? null) as Json) === canonicalJson((b ?? null) as Json);

/** The columns in which two rows differ by somebody's doing. */
export const columnsApart = (table: string, a: Row, b: Row): string[] =>
	Object.keys(a).filter((c) => !follows(table, c) && !sameValue(a[c], b[c]));

export const timesOf = (payload: Payload | null) =>
	payload?.times as Times | undefined;
const rowOf = (payload: Payload | null) =>
	(payload?.row as Row | undefined) ?? null;

/** The person's own columns of a shared row: without a record they hold these. */
function clearedLink(table: string, id: string): Row | null {
	const specs: Readonly<Record<string, SealedColumns>> = SEALED_COLUMNS;
	return Object.hasOwn(specs, table) ? { id, ...specs[table]?.cleared } : null;
}

/** When a row was made. One that legs move was written last by the last leg, which says nothing of it. */
function madeAt(table: string, row: Row, times: Times | undefined): string {
	if (!Object.hasOwn(LEG_MOVES, table)) return times?.[ROW] ?? "";
	return String(row.recordedAt ?? row.createdAt);
}

/**
 * This version is a deletion some phone put back as a copy of no known age
 * (mended.ts; later ones carry the mark on, and are somebody's own), after a
 * restore: it may be older than somebody's word that the row stays, which left
 * no trace in the row, so whoever has the row is asked. Not of a leg that only
 * went with its expense or transfer (mend.ts), which says of itself when it went.
 */
export function mayBeOld(theirs: Payload | null, version: number): boolean {
	const { from, at } = mendedIn(theirs) ?? {};
	const isPutBack = from === 0 && at === version;
	return theirs?.deleted === true && theirs.check !== true && isPutBack;
}

/**
 * What the server lost of `mine`, a record's content on this phone, given what
 * it has now, or null for nothing. `sure`: the server's copy is an older or
 * another one. Otherwise it is newer, and only a change of this phone that the
 * copy's own times do not know of is lost. A record that was given up knows of
 * nothing, so under it all this phone had is lost, whoever wrote it and when,
 * and so it is under a deletion nobody knows the age of.
 */
export function lostOf(
	record: string,
	mine: Payload,
	theirs: Payload | null,
	sure: boolean,
	/** The version of `theirs`. */
	version = 0,
): SetAsideRow | null {
	const place = placeOf(mine);
	if (!place || place.table === "MonthClose") return null;
	const { table, rowId } = place;
	const cleared = clearedLink(table, rowId);
	const [has, was] = [rowOf(mine) ?? cleared, rowOf(theirs) ?? cleared];
	const [myTimes, theirTimes] = [timesOf(mine), timesOf(theirs)];
	const myTime = myTimes?.[ROW] ?? "";
	const base = { record, table, rowId };
	const isAll = isGivenUp(theirs) || mayBeOld(theirs, version);
	if (has && was) {
		// A column nobody changed on this phone's side is only what it was before.
		const columns = columnsApart(table, has, was).filter((c) => {
			if (isAll) return true;
			const [mineAt, theirsAt] = [
				timeOf(table, c, myTimes),
				timeOf(table, c, theirTimes),
			];
			// The two values differ. Under `sure` the times say nothing more: after an
			// edit by a clock that was ahead all later ones have the same time.
			return sure ? mineAt : mineAt > theirsAt;
		});
		const at = new Set(columns.map((c) => timeOf(table, c, myTimes)));
		return columns.length > 0
			? {
					...base,
					change: "edited",
					mine: has,
					was,
					columns,
					madeAt: [...at].sort(),
				}
			: null;
	}
	if (has)
		return sure || isAll || myTime > (theirTimes?.[ROW] ?? "")
			? {
					...base,
					change: "added",
					mine: has,
					was: null,
					madeAt: [madeAt(table, has, myTimes)],
				}
			: null;
	return was && (sure || myTime > deletedAt(theirTimes))
		? { ...base, change: "removed", mine: null, was, madeAt: [myTime] }
		: null;
}

/** The rows it is part of. */
export function wholesOf({
	table,
	mine,
	was,
}: Pick<SetAsideRow, "table" | "mine" | "was">): string[] {
	const row = (mine ?? was) as Row;
	const key = String(row.key ?? "");
	if (table === "BudgetRowValue") return [`Expense:${rowIdOfFrozenKey(key)}`];
	if (table === "IncomeRuleRun") return [`Expense:${row.expenseId}`];
	return namedBy(table, row)
		.filter((ref) => !STANDS_ALONE.includes(ref.table))
		.map((ref) => `${ref.table}:${ref.id}`);
}

/**
 * The lost rows in choices. A row that is made again goes with the one it was
 * made of, or not at all. Rows that name each other are one choice, as a group
 * and its main envelope: neither stands or goes without the other.
 */
export function choicesOf(lost: readonly SetAsideRow[]): SetAsideRow[][] {
	const parent = new Map<string, string>();
	const top = (name: string): string => {
		const up = parent.get(name) ?? name;
		return up === name ? name : top(up);
	};
	const join = (a: string, b: string) => void parent.set(top(a), top(b));
	const nameIn = (r: SetAsideRow) => nameOf(r.table, r.rowId);
	const names = new Set(lost.map(nameIn));
	for (const row of lost) {
		const wholes = wholesOf(row);
		if (!MADE_AGAIN.includes(row.table))
			for (const at of row.madeAt) if (at) join(nameIn(row), `at:${at}`);
		// The legs of an entry the server still has too: one that was deleted and
		// taken back has another leg since, and nobody can want just one half of that.
		for (const whole of wholes)
			if (names.has(whole) || row.table === "AccountLeg")
				join(nameIn(row), whole);
	}
	for (const [a, b] of inRings(lost)) join(a, b);
	const groups = new Map<string, SetAsideRow[]>();
	for (const row of lost) {
		const name = top(nameIn(row));
		groups.set(name, [...(groups.get(name) ?? []), row]);
	}
	return [...groups.values()].filter((rows) =>
		rows.some(({ table }) => !MADE_AGAIN.includes(table)),
	);
}

/** Copies of every row the choice names, and of the ones those name. */
export function parentsOf(
	choice: readonly SetAsideRow[],
	mine: (table: string, id: string) => Row | undefined,
	entries: Entries,
): FullRow[] {
	const found = new Map<string, FullRow>();
	const before = (account: Row, id: string) =>
		balanceBefore(account, entries.legs.get(id) ?? []);
	const visit = (table: string, row: Row) => {
		for (const ref of namedBy(table, row)) {
			const name = `${ref.table}:${ref.id}`;
			const copy = found.has(name) ? undefined : mine(ref.table, ref.id);
			if (!copy) continue;
			const { table: to, id } = ref;
			const stored = to === "AssetAccount" ? before(copy, id) : copy;
			found.set(name, { table: to, id, row: stored });
			visit(to, copy);
		}
	};
	for (const { table, rowId, mine: row } of choice) {
		if (!row) continue;
		if (table === "AssetAccount")
			found.set(`${table}:${rowId}`, {
				table,
				id: rowId,
				row: before(row, rowId),
			});
		visit(table, row);
	}
	return [...found.values()];
}

/**
 * A stored leg as the domain moves money by it. The trigger leaves a typed
 * balance to its handler, which writes the account itself; here the leg is all
 * there is, so it moves the balance like any other.
 */
export function movingLeg(row: Row): Leg {
	const source = row.source as AccountLegSource;
	return {
		accountId: row.accountId as string | null,
		amount: String(row.amount),
		date: new Date(row.date as string),
		createdAt: new Date(row.createdAt as string),
		source: source === "BALANCE_UPDATE" ? "TRANSFER" : source,
		countedUnits: String(row.countedUnits),
	};
}

export const legAccount = (row: Row): LegAccount => ({
	type: String(row.type),
	currency: String(row.currency),
	balance: String(row.balance),
	countedUnits: String(row.countedUnits),
	exchangeRate: row.exchangeRate === null ? null : String(row.exchangeRate),
});

/** The balance of an account with the money of these legs put in, or taken out. */
export function balanceWith(
	account: Row,
	legs: readonly Row[],
	op: "insert" | "delete",
): string {
	const id = String(account.id);
	const changes = legs.map((leg): LegChange => ({ op, leg: movingLeg(leg) }));
	const { accounts } = applyLegs(
		{ accounts: new Map([[id, legAccount(account)]]), snapshots: [] },
		changes,
	);
	return dec(String(accounts.get(id)?.balance)).toFixed();
}

/** The account before these legs. What it counts then is not in there: counted.ts says. */
export const balanceBefore = (account: Row, legs: readonly Row[]): Row => ({
	...account,
	balance: balanceWith(account, legs, "delete"),
});

/** What legs move in an account, as text. */
export const moneyOf = ({ balance, countedUnits }: LegAccount) => ({
	balance: dec(balance).toFixed(),
	countedUnits: dec(countedUnits).toFixed(),
});

/** Whether the server's rows have all of the choice by now: another phone kept it, or did the same. */
export function isBack(
	{ rows, at, undone }: Aside,
	/** By the row and not by its record's id: that may be of the key set of before. */
	held: (table: string, rowId: string) => Payload | null | undefined,
): boolean {
	return rows.every((lost) => {
		const { table, rowId, change, mine, columns } = lost;
		// The next Keep brings such a row along when it is needed.
		if (MADE_AGAIN.includes(table) || lost.brought) return true;
		const now = held(table, rowId) ?? null;
		const row = rowOf(now) ?? clearedLink(table, rowId);
		if (change === "removed") return !row;
		// Back, and deleted by somebody who saw it: not by the undo that lists it.
		if (!row)
			return change === "added" && !undone && (timesOf(now)?.[ROW] ?? "") > at;
		// One that is there again with other content is not the one that was lost.
		return change === "added"
			? !!mine && columnsApart(table, mine, row).length === 0
			: (columns ?? []).every((c) => sameValue(row[c], mine?.[c]));
	});
}
