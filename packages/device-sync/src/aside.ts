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
	recordSpec,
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
	type LegSnapshot,
} from "@retrospend/domain/accounts/apply-legs";
import { rowIdOfFrozenKey } from "@retrospend/domain/envelope/valuer";
import { dec } from "@retrospend/domain/precise-decimal";
import { follows, LEG_MOVES } from "./derived";
import { deletedAt, ROW, type Times, timeOf } from "./edits";
import { type Payload, placeOf } from "./records";
import type { FullRow, SetAsideRow } from "./types";

type Row = FullRow["row"];

export interface Aside {
	id: string;
	/** When the loss was found. */
	at: string;
	/** Kept once, and listed again by the undo of that, whose key is its id. */
	undone?: true;
	rows: SetAsideRow[];
	/** Copies of the rows these name, for one that is gone when they are kept. An account's is as it was before its legs. */
	parents: FullRow[];
}

/** Rows made from other rows when a budget is read or a month closes: the phones make them again. */
const MADE_AGAIN: readonly string[] = ["MonthClose", "BudgetRowValue"];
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

const timesOf = (payload: Payload | null) =>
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
 * What the server lost of `mine`, a record's content on this phone, given what
 * it has now, or null for nothing. `sure`: the server's copy is an older or
 * another one. Otherwise it is newer, and only a change of this phone that the
 * copy's own times do not know of is lost.
 */
export function lostOf(
	record: string,
	mine: Payload,
	theirs: Payload | null,
	sure: boolean,
): SetAsideRow | null {
	const place = placeOf(mine);
	if (!place || place.table === "MonthClose") return null;
	const { table, rowId } = place;
	const cleared = clearedLink(table, rowId);
	const [has, was] = [rowOf(mine) ?? cleared, rowOf(theirs) ?? cleared];
	const [myTimes, theirTimes] = [timesOf(mine), timesOf(theirs)];
	const myTime = myTimes?.[ROW] ?? "";
	const base = { record, table, rowId };
	if (has && was) {
		// A column nobody changed on this phone's side is only what it was before.
		const columns = columnsApart(table, has, was).filter((c) => {
			const [mineAt, theirsAt] = [
				timeOf(table, c, myTimes),
				timeOf(table, c, theirTimes),
			];
			return sure ? mineAt && mineAt !== theirsAt : mineAt > theirsAt;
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
		return sure || myTime > (theirTimes?.[ROW] ?? "")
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

/** The rows a row names, by column. */
export const namedBy = (table: string, row: Row) =>
	Object.entries(recordSpec(table as SetAsideRow["table"]).refs).flatMap(
		([column, to]) =>
			typeof row[column] === "string" && to !== "User"
				? [{ column, table: to, id: row[column] }]
				: [],
	);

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

/** The lost rows in choices. A row that is made again goes with the one it was made of, or not at all. */
export function choicesOf(lost: readonly SetAsideRow[]): SetAsideRow[][] {
	const parent = new Map<string, string>();
	const top = (name: string): string => {
		const up = parent.get(name) ?? name;
		return up === name ? name : top(up);
	};
	const join = (a: string, b: string) => void parent.set(top(a), top(b));
	const nameOf = (r: SetAsideRow) => `${r.table}:${r.rowId}`;
	const names = new Set(lost.map(nameOf));
	for (const row of lost) {
		const wholes = wholesOf(row);
		if (!MADE_AGAIN.includes(row.table))
			for (const at of row.madeAt) if (at) join(nameOf(row), `at:${at}`);
		for (const whole of wholes) if (names.has(whole)) join(nameOf(row), whole);
	}
	const groups = new Map<string, SetAsideRow[]>();
	for (const row of lost) {
		const name = top(nameOf(row));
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
	legsOf: (accountId: string) => Row[],
): FullRow[] {
	const found = new Map<string, FullRow>();
	const visit = (table: string, row: Row) => {
		for (const ref of namedBy(table, row)) {
			const name = `${ref.table}:${ref.id}`;
			const copy = found.has(name) ? undefined : mine(ref.table, ref.id);
			if (!copy) continue;
			const { table: to, id } = ref;
			const stored =
				to === "AssetAccount" ? beforeLegs(copy, legsOf(id)) : copy;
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
				row: beforeLegs(row, legsOf(rowId)),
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

/** The account without what these legs brought or took. */
export function beforeLegs(account: Row, legs: readonly Row[]): Row {
	const id = String(account.id);
	const changes = legs.map(
		(leg): LegChange => ({ op: "delete", leg: movingLeg(leg) }),
	);
	const { accounts } = applyLegs(
		{ accounts: new Map([[id, legAccount(account)]]), snapshots: [] },
		changes,
	);
	return { ...account, ...moneyOf(accounts.get(id) as LegAccount) };
}

/** What legs move in an account, as text. */
export const moneyOf = ({ balance, countedUnits }: LegAccount) => ({
	balance: dec(balance).toFixed(),
	countedUnits: dec(countedUnits).toFixed(),
});

/** A recorded balance as the domain moves it. */
export const legSnapshot = (row: Row): LegSnapshot => ({
	id: String(row.id),
	accountId: String(row.accountId),
	date: new Date(row.date as string),
	balance: String(row.balance),
	balanceInUSD: String(row.balanceInUSD),
	currency: row.currency as string | null,
	recordedAt: new Date(row.recordedAt as string),
});
export const usdText = (row: LegSnapshot) => ({
	balance: dec(row.balance).toFixed(),
	balanceInUSD: dec(row.balanceInUSD).toFixed(),
});

/** Whether the server's rows have all of the choice by now: another phone kept it, or did the same. */
export function isBack(
	{ rows, at, undone }: Aside,
	held: (record: string) => Payload | null | undefined,
): boolean {
	return rows.every(({ record, table, rowId, change, mine, columns }) => {
		if (MADE_AGAIN.includes(table)) return true;
		const now = held(record) ?? null;
		const row = rowOf(now) ?? clearedLink(table, rowId);
		if (change === "removed") return !row;
		// Back, and deleted by somebody who saw it: not by the undo that lists it.
		if (!row)
			return change === "added" && !undone && (timesOf(now)?.[ROW] ?? "") > at;
		return (
			change === "added" ||
			(columns ?? []).every((c) => sameValue(row[c], mine?.[c]))
		);
	});
}
