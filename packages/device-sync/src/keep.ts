// Puts a set-aside choice back: an action like any other, run on whatever the
// rows are now, in the view and again before it is sent. The rows go in through
// the database's client, so its triggers move the balances as they are now. A
// row that is there already is left alone, so keeping the same choice on two
// phones books it once.
import {
	isRecordModel,
	recordSpec,
	SEALED_MODELS,
} from "@retrospend/api-contract/protection-inventory";
import {
	fromWireRow,
	toWireRow,
	type WireRow,
} from "@retrospend/api-contract/protection-rows";
import {
	applyLegs,
	type LegAccount,
	type LegChange,
	type LegSnapshot,
} from "@retrospend/domain/accounts/apply-legs";
import {
	type AssetType,
	balanceEffect,
	cappedCounted,
} from "@retrospend/domain/accounts/places";
import { dec } from "@retrospend/domain/precise-decimal";
import {
	type Aside,
	columnsApart,
	legAccount,
	MADE_AGAIN,
	moneyOf,
	movedMoney,
	movingLeg,
	namedBy,
	transfersOf,
} from "./aside";
import { follows } from "./derived";
import { aloneColumns } from "./edits";
import { rowIdOf } from "./records";
import type {
	Clash,
	DeviceDb,
	FullRow,
	Outcome,
	RowChange,
	SetAsideRow,
} from "./types";

type Row = FullRow["row"];
type Table = SetAsideRow["table"];
type Args = Record<string, unknown>;
type Client = Record<string, Record<string, (args: Args) => Promise<unknown>>>;

/** No route of the contract: this package runs it itself. */
export const KEEP_ROUTE: readonly string[] = ["sync", "keep"];
export const isKeep = (route: readonly string[]) =>
	route.join(".") === KEEP_ROUTE.join(".");
/** Takes a kept choice out again. Its token is the choice turned around, so it runs like one. */
export const UNDO_KEEP_ROUTE: readonly string[] = ["sync", "undo"];
export const isUndoKeep = (route: readonly string[]) =>
	route.join(".") === UNDO_KEEP_ROUTE.join(".");
export type KeepInput = Pick<Aside, "rows" | "parents"> & {
	/** It takes a kept choice back, so nothing that was changed since is touched. */
	isUndo?: true;
};

/** What a run changed, as the choice that puts it back. What only follows from other rows does so again. */
export function turnedAround(
	changes: readonly RowChange[],
	idOf: (change: RowChange) => string,
): KeepInput {
	const rows = changes.flatMap((change): SetAsideRow[] => {
		const { before, after } = change;
		if (!isRecordModel(change.table)) return [];
		const { table } = change;
		const row = (before ?? after) as WireRow;
		const base = { record: idOf(change), table, rowId: rowIdOf(table, row) };
		const more = { ...base, mine: before, was: after, madeAt: [] };
		if (!before) return [{ ...more, change: "removed" }];
		if (!after) return [{ ...more, change: "added" }];
		const columns = columnsApart(table, before, after);
		return columns.length > 0 ? [{ ...more, change: "edited", columns }] : [];
	});
	// What comes back with an account moves it again, so its copy is of before that.
	const gone = (table: string) =>
		changes.flatMap((c) =>
			c.table === table && c.before && !c.after ? [c.before] : [],
		);
	const parents = gone("AssetAccount").map((row): FullRow => {
		const legs = gone("AccountLeg").filter((leg) => leg.accountId === row.id);
		const before = movedMoney(row, legs, gone("Transfer"), "delete");
		return { table: "AssetAccount", id: String(row.id), row: before };
	});
	return { rows, parents };
}

/** The choice a token stands for; no rows for a token that is none. */
export function keepInputOf(
	route: readonly string[],
	input: unknown,
): KeepInput {
	if (!isUndoKeep(route)) return input as KeepInput;
	try {
		const { token } = input as { token: string };
		const { rows, parents } = JSON.parse(token) as KeepInput;
		if (Array.isArray(rows) && Array.isArray(parents))
			return { rows, parents, isUndo: true };
	} catch {
		// No Keep gave it, and the runner refuses such an undo before it gets here.
	}
	return { rows: [], parents: [] };
}

/** A row that may not go in, of a kind the app makes by itself: an income rule's, or a month's own funding. */
class MadeAgain extends Error {
	constructor(readonly row: Row) {
		super("The app makes it again");
	}
}

/**
 * The choice without this row, and when an income rule made it, without all
 * that the rules moved for its income. The rules run on an income once, and its
 * run record says so: kept beside missing movements it would claim what never
 * happened, and movements kept beside a new run would count twice. So they go
 * together, and the rules run again where they still apply. A run the person
 * took back stays: it says that none may.
 */
function withoutRowOf(
	rows: readonly SetAsideRow[],
	{ id, ruleId, sourceExpenseId, batchId }: Row,
): SetAsideRow[] {
	const isOfRule = (row: Row | null) =>
		!!row?.ruleId &&
		(sourceExpenseId
			? row.sourceExpenseId === sourceExpenseId
			: row.batchId === batchId);
	const gone = new Set(
		rows.flatMap(({ table, rowId, mine }) =>
			table === "BudgetMovement" && (rowId === id || (ruleId && isOfRule(mine)))
				? [rowId]
				: [],
		),
	);
	return rows.filter(({ table, rowId, mine }) => {
		if (table === "IncomeRuleRun")
			return rowId !== sourceExpenseId || mine?.skipped === true;
		return !(
			table === "BudgetMovement" &&
			(gone.has(rowId) || gone.has(String(mine?.revertsId)))
		);
	});
}

class CannotKeep extends Error {
	constructor(readonly code: string) {
		super(code);
	}
}

/** In the order rows are restored: one comes after the rows it names. */
const rank = (table: string) =>
	table === "AssetSnapshot"
		? SEALED_MODELS.length + 1
		: table === "AccountLeg"
			? SEALED_MODELS.length
			: (SEALED_MODELS as readonly string[]).indexOf(table);

function tablesOf(db: DeviceDb) {
	const client = db.client as Client;
	const call = (table: Table, name: string, args: Args) => {
		const run = client[`${table[0]?.toLowerCase()}${table.slice(1)}`]?.[name];
		if (!run) throw new CannotKeep("cannot_keep");
		return run(args);
	};
	const keyOf = (table: Table, row: Row) =>
		Object.fromEntries(recordSpec(table).key.map((c) => [c, row[c]]));
	const wire = (table: Table, stored: unknown) =>
		toWireRow(table, stored as Row) as Row;
	return {
		async find(table: Table, key: Row): Promise<Row | null> {
			const where = keyOf(table, key);
			const stored = await call(table, "findFirst", { where });
			return stored ? wire(table, stored) : null;
		},
		has: async (table: Table, key: Row) =>
			(await call(table, "findFirst", { where: key })) !== null,
		async all(table: Table, where: Args): Promise<Row[]> {
			const rows = (await call(table, "findMany", { where })) as unknown[];
			return rows.map((row) => wire(table, row));
		},
		create: (table: Table, row: Row) =>
			call(table, "create", { data: fromWireRow(table, row as WireRow) }),
		remove: (table: Table, row: Row) =>
			call(table, "deleteMany", { where: keyOf(table, row) }),
		/** Writes these columns of `row`; the row's stamp is the action's time. */
		write(table: Table, row: Row, columns: readonly string[], at: string) {
			const values = fromWireRow(table, row as WireRow);
			const data: Args = Object.fromEntries(columns.map((c) => [c, values[c]]));
			if ("updatedAt" in recordSpec(table).columns)
				data.updatedAt = new Date(at);
			return call(table, "updateMany", { where: keyOf(table, row), data });
		},
	};
}
type Tables = ReturnType<typeof tablesOf>;

/** Whether every one of these rows is there. */
export async function areThere(
	db: DeviceDb,
	rows: readonly { table: string; key: Row }[],
): Promise<boolean> {
	const tables = tablesOf(db);
	for (const { table, key } of rows)
		if (!(await tables.has(table as Table, key))) return false;
	return true;
}

/** Deletes a row that is there, with what the database deletes along. */
export async function removeRow(
	db: DeviceDb,
	{ table, before }: RowChange,
): Promise<void> {
	await tablesOf(db).remove(table as Table, before ?? {});
}

export async function isAnyThere(
	db: DeviceDb,
	rows: readonly { table: string; key: Row }[],
): Promise<boolean> {
	for (const row of rows) if (await areThere(db, [row])) return true;
	return false;
}

type Kept = { outcome: Outcome; clashes: Clash[] };
/** What a run asks about the rows beyond the database. */
export interface Checks {
	/** Whether a budget movement may go in. */
	move(row: Row): Promise<Outcome>;
	/** Of a row that is not in the database: nobody here can say whether it is gone. */
	isUnknown(table: string, key: Row): boolean;
}
/** A row it needs is not in the database. */
const missing = (checks: Checks, table: string, key: Row) =>
	new CannotKeep(
		checks.isUnknown(table, key) ? "record_unreadable" : "not_found",
	);
const refused = (code: string): Kept => ({
	outcome: { ok: false, error: { code, status: 409 } },
	clashes: [],
});

/** Runs one choice. Nothing of it stays when it is refused: the caller rolls back. */
export async function keepRows(
	db: DeviceDb,
	{ rows, parents, isUndo }: KeepInput,
	at: string,
	checks: Checks,
): Promise<Kept> {
	let left = rows;
	for (;;) {
		const tx = db.begin();
		try {
			const input = { rows: left, parents, ...(isUndo && { isUndo }) };
			const kept = await keepOnce(db, input, at, checks);
			const isExact = isUndo || left.some(isBudgetGoing);
			if (isExact && kept.outcome.ok && takesMore(db.changesSince(tx), left)) {
				tx.rollback();
				return refused("changed_since");
			}
			tx.commit();
			return kept;
		} catch (error) {
			tx.rollback();
			if (!(error instanceof MadeAgain)) throw error;
			// A month's funding goes by itself, but an undo of it is the person's own.
			const { id, kind } = error.row;
			if (kind !== "RULE" && left.some((r) => r.mine?.revertsId === id))
				return refused("make_again");
			const fewer = withoutRowOf(left, error.row);
			// Only named by the choice: without it the rest cannot stand.
			if (fewer.length === left.length) return refused("cannot_keep");
			if (fewer.length === 0)
				return { outcome: { ok: true, value: {} }, clashes: [] };
			left = fewer;
		}
	}
}

/**
 * Whether the database deleted rows along that the choice does not name. Not
 * the rows the app makes by itself, which it makes again. Asked of what may take
 * nothing else out:
 *
 * - the undo of a Keep: a budget comes back alone when only its own record was
 *   lost, and taken out again it would take every envelope with it.
 * - a kept deletion of a budget: an envelope somebody added since goes with it,
 *   and its money. The app itself deletes no budget that is in use.
 *
 * Any other kept deletion takes along what the app's own delete does: a category
 * its links, an expense its parts.
 */
function takesMore(
	changes: readonly RowChange[],
	rows: readonly SetAsideRow[],
): boolean {
	const named = new Set(rows.map((r) => `${r.table}:${r.rowId}`));
	return changes.some(
		({ table, before, after }) =>
			before !== null &&
			!after &&
			isRecordModel(table) &&
			!MADE_AGAIN.includes(table) &&
			!named.has(`${table}:${rowIdOf(table, before as WireRow)}`),
	);
}

const isBudgetGoing = ({ table, change }: SetAsideRow) =>
	table === "BudgetBook" && change === "removed";

async function keepOnce(
	db: DeviceDb,
	{ rows, parents, isUndo }: KeepInput,
	at: string,
	checks: Checks,
): Promise<Kept> {
	const tables = tablesOf(db);
	const madeAt = ({ mine, was }: SetAsideRow) =>
		String((mine ?? was)?.createdAt ?? "");
	// Movements in the order they were made: one may move what another brought.
	const sorted = [...rows].sort(
		(a, b) =>
			rank(a.table) - rank(b.table) ||
			(a.table === "BudgetMovement" ? (madeAt(a) < madeAt(b) ? -1 : 1) : 0),
	);
	// A recorded balance is written last, from what the account holds by then.
	const recorded = sorted.filter((r) => r.table === "AssetSnapshot" && r.mine);
	const having = (change: SetAsideRow["change"]) =>
		sorted.filter((r) => r.change === change && !recorded.includes(r));
	try {
		// Money moved in with no income behind it counted units on the account
		// itself, and its row does not say how many.
		const isBlind = ({ table, mine, was }: SetAsideRow) => {
			const row = mine ?? was;
			return (
				table === "WealthTransfer" && row?.countOnly && !row.sourceExpenseId
			);
		};
		if (rows.some((r) => r.change !== "edited" && isBlind(r)))
			throw new CannotKeep("cannot_keep");
		for (const row of having("removed").reverse()) {
			if (isUndo && row.table === "BudgetMovement")
				await checkReversal(tables, row.was as Row, at, checks);
			await takeOut(tables, row, at, checks);
		}
		const clashes: Clash[] = [];
		// A row made anew may be what an edited one names now, so it goes first.
		const put = adder(tables, rows, parents, at, checks);
		const again: SetAsideRow[] = [];
		for (const row of having("added")) {
			const { table, mine } = row;
			const now = await tables.find(table, mine as Row);
			if (!now) await put(table, mine as Row);
			// Somebody wrote it anew since: it is made mine again, and all it covers is told.
			else {
				const columns = columnsApart(table, mine as Row, now);
				again.push({ ...row, was: mine, columns });
			}
		}
		for (const row of [...having("edited"), ...again])
			clashes.push(...(await editAgain(tables, row, put, at, checks)));
		if (isUndo && clashes.length > 0) throw new CannotKeep("changed_since");
		for (const row of recorded)
			await setSnapshot(tables, row.mine as Row, checks);
		for (const { mine } of having("added").filter(isTransfer))
			await checkWhole(tables, mine as Row);
		return { outcome: { ok: true, value: {} }, clashes };
	} catch (error) {
		if (error instanceof MadeAgain) throw error;
		// Also a row the database does not take beside the ones there are now.
		return refused(error instanceof CannotKeep ? error.code : "cannot_keep");
	}
}

/**
 * A kept movement goes out only when its money could go back now. That is asked
 * as the ordinary movement it comes to, by which way it runs: the app lets an
 * UNDO take an envelope below zero in the month that runs. The kept row is still
 * there then, and the one asked about is never written.
 */
async function checkReversal(
	tables: Tables,
	was: Row,
	at: string,
	checks: Checks,
): Promise<void> {
	const now = await tables.find("BudgetMovement", was);
	if (!now) return;
	const { fromEnvelopeId: to = null, toEnvelopeId: from = null } = now;
	const checked = await checks.move({
		...now,
		id: `undo:${now.id}`,
		kind: !from ? "ASSIGN" : to ? "MOVE" : "UNASSIGN",
		fromEnvelopeId: from,
		toEnvelopeId: to,
		revertsId: null,
		batchId: null,
		ruleId: null,
		sourceExpenseId: null,
		createdAt: at,
	});
	if (!checked.ok) throw new CannotKeep(checked.error.code);
}

const isTransfer = ({ table }: SetAsideRow) => table === "Transfer";

/** A transfer has a leg in each account it names. One nobody here could read is in no choice: its money would leave one and never reach the other. */
async function checkWhole(tables: Tables, transfer: Row): Promise<void> {
	const legs = await tables.all("AccountLeg", { transferId: transfer.id });
	for (const id of [transfer.fromAccountId, transfer.toAccountId])
		if (id && !legs.some((leg) => leg.accountId === id))
			throw new CannotKeep("cannot_keep");
}

/** Deletes a row again, unless it was changed since: a newer edit is never destroyed. One that nobody here can read is not gone: another phone may put it back. */
async function takeOut(
	tables: Tables,
	{ table, was }: SetAsideRow,
	at: string,
	checks: Checks,
): Promise<void> {
	const now = await tables.find(table, was as Row);
	if (!now && checks.isUnknown(table, was as Row))
		throw new CannotKeep("record_unreadable");
	if (!now) return;
	// Its own legs are out by now: any that is left was made since.
	const newer =
		table === "AssetAccount" &&
		(await tables.all("AccountLeg", { accountId: now.id })).length > 0;
	if (newer || columnsApart(table, now, was as Row).length > 0)
		throw new CannotKeep("changed_since");
	if (table === "AccountLeg") await typedLeg(tables, now, "delete", at);
	if (table === "Transfer") await moveCounted(tables, now, -1, at);
	await tables.remove(table, now);
}

/** Answers a function that puts a row in with the rows it names, when it is not there. */
function adder(
	tables: Tables,
	rows: readonly SetAsideRow[],
	parents: readonly FullRow[],
	at: string,
	checks: Checks,
) {
	const copies = new Map(parents.map((r) => [`${r.table}:${r.id}`, r.row]));
	for (const { table, rowId, mine, change } of rows) {
		const name = `${table}:${rowId}`;
		if (change === "added" && mine && !copies.has(name)) copies.set(name, mine);
	}
	/** On their way in: rows may name each other. */
	const under = new Set<string>();

	return async function put(table: Table, given: Row): Promise<void> {
		if (await tables.find(table, given)) return;
		const name = `${table}:${given.id}`;
		const row = { ...(copies.get(name) ?? given) };
		under.add(name);
		const later: string[] = [];
		for (const ref of namedBy(table, row)) {
			const to = `${ref.table}:${ref.id}`;
			const copy = copies.get(to);
			if (under.has(to)) {
				later.push(ref.column);
				row[ref.column] = null;
			} else if (copy) await put(ref.table as Table, copy);
		}
		if (table === "BudgetMovement") {
			const checked = await checks.move(row);
			if (!checked.ok) {
				const { code, data } = checked.error;
				const is = data as { madeAgain?: boolean } | undefined;
				throw is?.madeAgain ? new MadeAgain(row) : new CannotKeep(code);
			}
		}
		await tables.create(
			table,
			table === "AssetAccount" ? await withItsLegs(tables, row) : row,
		);
		under.delete(name);
		if (later.length > 0)
			await tables.write(table, { ...row, ...copies.get(name) }, later, at);
		if (table === "AccountLeg") await typedLeg(tables, row, "insert", at);
		if (table === "Transfer") await moveCounted(tables, row, 1, at);
	};
}

/**
 * Makes an edit again on the row as it is now. Columns that mean something each
 * by itself are written one by one; the rest of a row (an amount, its currency,
 * its rate) goes together. What somebody else changed since is reported.
 */
async function editAgain(
	tables: Tables,
	{ table, mine, was, columns }: SetAsideRow,
	put: (table: Table, row: Row) => Promise<void>,
	at: string,
	checks: Checks,
): Promise<Clash[]> {
	const [row, before] = [mine as Row, was as Row];
	const now = await tables.find(table, row);
	if (!now) throw missing(checks, table, row);
	const apart = columnsApart(table, row, now);
	const open = (columns ?? []).filter((c) => apart.includes(c));
	if (open.length === 0) return [];
	const alone = aloneColumns(table);
	const isWhole = open.some((c) => !alone.includes(c));
	const written = Object.keys(row).filter((c) =>
		alone.includes(c) ? open.includes(c) : isWhole && !follows(table, c),
	);
	for (const ref of namedBy(table, row))
		if (written.includes(ref.column)) await putNamed(tables, put, ref);
	if (table === "AccountLeg") await typedLeg(tables, now, "delete", at);
	const data = { ...row };
	if (typeof now.version === "number") {
		data.version = now.version + 1;
		written.push("version");
	}
	await tables.write(table, data, written, at);
	if (table === "AccountLeg") await typedLeg(tables, row, "insert", at);
	const changed = columnsApart(table, now, before).filter(
		(c) => written.includes(c) && apart.includes(c),
	);
	const pick = (from: Row) =>
		Object.fromEntries(changed.map((c) => [c, from[c] ?? null]));
	return changed.length > 0
		? [{ kept: "mine", mine: pick(row), theirs: pick(now) }]
		: [];
}

async function putNamed(
	tables: Tables,
	put: (table: Table, row: Row) => Promise<void>,
	{ table, id }: { table: string; id: unknown },
): Promise<void> {
	// Its copy is among the parents, which `put` looks up by id.
	if (table !== "ExchangeRate" && !(await tables.find(table as Table, { id })))
		await put(table as Table, { id });
}

// ── Money ─────────────────────────────────────────────────────────────────

/** A copy of an account is of before its legs. The ones that are there without it moved it all the same, and no trigger fires for them again. */
async function withItsLegs(tables: Tables, account: Row): Promise<Row> {
	const legs = await tables.all("AccountLeg", { accountId: account.id });
	const transfers: Row[] = [];
	for (const id of transfersOf(legs)) {
		const transfer = await tables.find("Transfer", { id });
		if (transfer) transfers.push(transfer);
	}
	return movedMoney(account, legs, transfers, "insert");
}

/** An account with its snapshots, as the domain moves them. */
async function moneyAt(tables: Tables, accountId: string) {
	const account = await tables.find("AssetAccount", { id: accountId });
	const snapshots = await tables.all("AssetSnapshot", { accountId });
	return account && { account, snapshots };
}
const legSnapshot = (row: Row): LegSnapshot => ({
	id: String(row.id),
	accountId: String(row.accountId),
	date: new Date(row.date as string),
	balance: String(row.balance),
	balanceInUSD: String(row.balanceInUSD),
	currency: row.currency as string | null,
	recordedAt: new Date(row.recordedAt as string),
});
const usdText = (row: LegSnapshot) => ({
	balance: dec(row.balance).toFixed(),
	balanceInUSD: dec(row.balanceInUSD).toFixed(),
});

/** Moves the balance by the leg of a typed balance, which the trigger leaves to the one who writes it. */
async function typedLeg(
	tables: Tables,
	leg: Row,
	op: "insert" | "delete",
	at: string,
): Promise<void> {
	if (leg.source !== "BALANCE_UPDATE" || !leg.accountId) return;
	const id = String(leg.accountId);
	const money = await moneyAt(tables, id);
	if (!money) return;
	const after = applyLegs(
		{
			accounts: new Map([[id, legAccount(money.account)]]),
			snapshots: money.snapshots.map(legSnapshot),
		},
		[{ op, leg: { ...movingLeg(leg), countedUnits: "0" } }],
	);
	const account = moneyOf(after.accounts.get(id) as LegAccount);
	await tables.write(
		"AssetAccount",
		{ ...money.account, ...account },
		["balance", "countedUnits"],
		at,
	);
	for (const [i, row] of money.snapshots.entries())
		await tables.write(
			"AssetSnapshot",
			{ ...row, ...usdText(after.snapshots[i] as LegSnapshot) },
			["balance", "balanceInUSD"],
			at,
		);
}

/** The counted units a transfer took from one account and gave the other (transfers/create.mutation.ts); its row says how many. */
async function moveCounted(
	tables: Tables,
	transfer: Row,
	sign: 1 | -1,
	at: string,
): Promise<void> {
	for (const [id, units, way] of [
		[transfer.fromAccountId, transfer.countedFromUnits, -sign],
		[transfer.toAccountId, transfer.countedToUnits, sign],
	]) {
		const by = dec(String(units)).mul(Number(way));
		if (by.isZero() || !id) continue;
		const account = await tables.find("AssetAccount", { id });
		if (!account) continue;
		const moved = dec(String(account.countedUnits)).plus(by);
		const counted = moved.isNegative() ? dec(0) : moved;
		// Going in, the money comes after its units, with the legs, and the trigger
		// holds them to the balance then.
		const held =
			sign === 1
				? counted
				: cappedCounted(
						String(account.type),
						counted,
						dec(String(account.balance)),
					);
		const countedUnits = held.toFixed();
		const next = { ...account, countedUnits };
		await tables.write("AssetAccount", next, ["countedUnits"], at);
	}
}

/**
 * Records a balance of a day again. It says what the account held then: what it
 * holds now, less the legs of a later day and the ones made after it was
 * recorded. Its worth in USD moves with it, by the domain's rule.
 */
async function setSnapshot(
	tables: Tables,
	mine: Row,
	checks: Checks,
): Promise<void> {
	const { accountId, date } = mine;
	const id = String(accountId);
	const money = await moneyAt(tables, id);
	if (!money) throw missing(checks, "AssetAccount", { id });
	const sameDay = money.snapshots.find((s) => s.date === date);
	// The day has this one or a newer one already.
	if (sameDay && String(sameDay.recordedAt) >= String(mine.recordedAt)) return;
	const outside = (await tables.all("AccountLeg", { accountId })).filter(
		(leg) =>
			String(leg.date) > String(date) ||
			String(leg.createdAt) > String(mine.recordedAt),
	);
	const then = applyLegs(
		{ accounts: new Map([[id, legAccount(money.account)]]), snapshots: [] },
		outside.map((leg): LegChange => ({ op: "delete", leg: movingLeg(leg) })),
	).accounts.get(id) as LegAccount;
	const apart = dec(then.balance).minus(dec(String(mine.balance)));
	const own = legSnapshot(mine);
	const moved = applyLegs(
		{
			accounts: new Map([[id, legAccount(money.account)]]),
			snapshots: [
				own,
				...money.snapshots.filter((s) => s !== sameDay).map(legSnapshot),
			],
		},
		[
			{
				op: "insert",
				leg: {
					accountId: id,
					amount: balanceEffect(money.account.type as AssetType, apart),
					date: own.date,
					createdAt: own.recordedAt,
					source: "TRANSFER",
					countedUnits: "0",
				},
			},
		],
	).snapshots[0] as LegSnapshot;
	const row = { ...mine, ...(apart.isZero() ? {} : usdText(moved)) };
	if (!sameDay) return void (await tables.create("AssetSnapshot", row));
	const next = { ...row, id: sameDay.id };
	const columns = Object.keys(row).filter((c) => c !== "id");
	await tables.write("AssetSnapshot", next, columns, String(mine.recordedAt));
}
