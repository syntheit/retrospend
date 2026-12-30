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
import type { WireRow } from "@retrospend/api-contract/protection-rows";
import { type Aside, balanceBefore, columnsApart } from "./aside";
import { type CountedCopy, countAgain, entriesOf, isBlind } from "./counted";
import { follows } from "./derived";
import { aloneColumns } from "./edits";
import {
	isMovedAlready,
	setSnapshot,
	typedLeg,
	withItsLegs,
} from "./keep-money";
import {
	CannotKeep,
	emptied,
	type IsUnknown,
	missing,
	type Row,
	type Table,
	type Tables,
	tablesOf,
} from "./keep-tables";
import { MADE_AGAIN, namedBy, nameOf, placeIn, usedBy } from "./namers";
import { rowIdOf } from "./records";
import type {
	Clash,
	DeviceDb,
	FullRow,
	Outcome,
	RowChange,
	SetAsideRow,
} from "./types";
import { type Undoing, whatGoes } from "./undo-keep";

/** No route of the contract: this package runs it itself. */
export const KEEP_ROUTE: readonly string[] = ["sync", "keep"];
export const isKeep = (route: readonly string[]) =>
	route.join(".") === KEEP_ROUTE.join(".");
/** Takes a kept choice out again. Its token is the choice turned around, so it runs like one. */
export const UNDO_KEEP_ROUTE: readonly string[] = ["sync", "undo"];
export const isUndoKeep = (route: readonly string[]) =>
	route.join(".") === UNDO_KEEP_ROUTE.join(".");
export type KeepInput = Pick<
	Aside,
	"rows" | "parents" | "counts" | "asks" | "ended"
> & {
	/** It takes a kept choice back, so nothing that was changed since is touched. */
	isUndo?: true;
};

/** What a run changed, as the choice that puts it back. What only follows from other rows does so again. `chosen`: of a Keep, the rows its choice lists as lost; any other it put in was brought along. */
export function turnedAround(
	changes: readonly RowChange[],
	idOf: (change: RowChange) => string,
	counts: CountedCopy[],
	chosen?: readonly string[],
): KeepInput {
	const rows = changes.flatMap((change): SetAsideRow[] => {
		const { before, after } = change;
		if (!isRecordModel(change.table)) return [];
		const { table } = change;
		const row = (before ?? after) as WireRow;
		const base = { record: idOf(change), table, rowId: rowIdOf(table, row) };
		const more = { ...base, mine: before, was: after, madeAt: [] };
		const isBrought = chosen && !chosen.includes(nameOf(table, base.rowId));
		if (!before)
			return [
				{ ...more, change: "removed", ...(isBrought && { brought: true }) },
			];
		if (!after) return [{ ...more, change: "added" }];
		const columns = columnsApart(table, before, after);
		return columns.length > 0 ? [{ ...more, change: "edited", columns }] : [];
	});
	// What comes back with an account moves it again, so its copy is of before that.
	const { legs } = entriesOf(
		changes.flatMap(({ table, before }) =>
			before ? [{ table, row: before }] : [],
		),
	);
	const parents = changes.flatMap(({ table, before, after }): FullRow[] => {
		if (table !== "AssetAccount" || !before || after) return [];
		const id = String(before.id);
		return [{ table, id, row: balanceBefore(before, legs.get(id) ?? []) }];
	});
	return { rows, parents, counts };
}

/** The choice a token stands for; no rows for a token that is none. */
export function keepInputOf(
	route: readonly string[],
	input: unknown,
): KeepInput {
	if (isKeep(route)) return input as KeepInput;
	if (!isUndoKeep(route)) return { rows: [], parents: [] };
	try {
		const { token } = input as { token: string };
		const { rows, parents, counts, asks } = JSON.parse(token) as KeepInput;
		const more = {
			...(counts && { counts }),
			...(asks && { asks }),
		};
		if (Array.isArray(rows) && Array.isArray(parents))
			return { rows, parents, ...more, isUndo: true };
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

const isOptional = (table: Table, column: string) =>
	!!recordSpec(table).columns[column]?.endsWith("?");

/** In the order rows are restored: one comes after the rows it names. */
const rank = (table: string) =>
	table === "AssetSnapshot"
		? SEALED_MODELS.length + 1
		: table === "AccountLeg"
			? SEALED_MODELS.length
			: (SEALED_MODELS as readonly string[]).indexOf(table);

type Kept = {
	outcome: Outcome;
	clashes: Clash[];
	/** What the undo has to know of the accounts it moves. */
	counts?: CountedCopy[];
	/** Of an undo: the rows it took out that the Keep had only brought along, by name. */
	took?: string[];
};
/** What a run asks about the rows beyond the database. */
export interface Checks {
	/** Whether a budget movement may go in. */
	move(row: Row): Promise<Outcome>;
	/** Of a row that is not in the database: nobody here can say whether it is gone. */
	isUnknown: IsUnknown;
	/** What the undo of a Keep goes by. */
	undoing: Undoing;
}
const refused = (code: string): Kept => ({
	outcome: { ok: false, error: { code, status: 409 } },
	clashes: [],
});

/** Runs one choice. Nothing of it stays when it is refused: the caller rolls back. */
export async function keepRows(
	db: DeviceDb,
	{ rows, parents, counts, isUndo }: KeepInput,
	at: string,
	checks: Checks,
): Promise<Kept> {
	// What an earlier Keep of it brought along comes in the same way again: with a
	// chosen row that names it, from its copy among the parents.
	let left = isUndo ? rows : rows.filter((row) => !row.brought);
	for (;;) {
		const tx = db.begin();
		try {
			const input = { rows: left, parents, ...(isUndo && { isUndo }) };
			const kept = await keepOnce(db, input, at, checks);
			const isExact = left.some(isBudgetGoing);
			if (isExact && kept.outcome.ok && takesMore(db.changesSince(tx), left)) {
				tx.rollback();
				return refused("changed_since");
			}
			const changes = db.changesSince(tx);
			const undo = await countAgain(
				tablesOf(db),
				kept.outcome.ok ? changes : [],
				counts ?? [],
				at,
				({ table, after }) => checks.isUnknown(table, after as Row),
			);
			tx.commit();
			return { ...kept, counts: undo };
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
 * the rows the app makes by itself, which it makes again. Asked of a kept deletion
 * of a budget: an envelope somebody added since goes with it, and its money, and
 * the app itself deletes no budget that is in use. Any other kept deletion takes
 * along what the app's own delete does: a category its links, an expense its
 * parts. Of the undo of a Keep what uses a row keeps it there (undo-keep.ts).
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

/**
 * Whether the rows are as this choice would have them. Rows it put in may be
 * there by somebody else, who knew nothing of the rest of it: what it changes in
 * another row, or one it had found there. And a row that was lost whole may be
 * there by the Keep of another phone, which had an older one: it is only done with
 * when it says the same, or whoever wrote it had seen this one (`hadSeen`).
 */
export async function isAsWanted(
	db: DeviceDb,
	{ rows }: KeepInput,
	hadSeen: (row: SetAsideRow) => boolean,
): Promise<boolean> {
	const tables = tablesOf(db);
	for (const one of rows) {
		const { table, change, mine, was, columns, brought } = one;
		if (brought || MADE_AGAIN.includes(table)) continue;
		const now = await tables.find(table, (mine ?? was) as Row);
		if (!now !== (change === "removed")) return false;
		const apart = now && mine ? columnsApart(table, mine, now) : [];
		if (columns?.some((column) => apart.includes(column))) return false;
		if (change === "added" && apart.length > 0 && !hadSeen(one)) return false;
	}
	return true;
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
		if (rows.some((r) => r.change !== "edited" && isBlind(r)))
			throw new CannotKeep("cannot_keep");
		const out = having("removed").reverse();
		const going = isUndo
			? await whatGoes(tables, out, rows, checks.isUnknown, checks.undoing)
			: null;
		// What an edited row names now goes once that row is as it was.
		const named = having("edited").flatMap(({ table, was }) =>
			usedBy(table, was as Row),
		);
		const isLate = ({ table, rowId, brought }: SetAsideRow) =>
			brought || named.includes(nameOf(table, rowId));
		const goes = going?.rows ?? [];
		for (const row of goes.filter((r) => !isLate(r)))
			await putOut(tables, row, goes, at, checks);
		// All of them first: the database lets go of a row it takes out in others.
		for (const row of going ? [] : out) await mayTakeOut(tables, row, checks);
		for (const row of going ? [] : out) await takeOut(tables, row, at);
		const clashes: Clash[] = [];
		// A row made anew may be what an edited one names now, so it goes first.
		const put = adder(tables, rows, parents, at, checks);
		const again: SetAsideRow[] = [];
		for (const row of having("added")) {
			const { table, mine } = row;
			const now = await tables.find(table, mine as Row);
			if (!now) {
				const isLeg = table === "AccountLeg";
				if (isLeg && (await isMovedAlready(tables, mine as Row))) continue;
				await put(table, mine as Row);
			}
			// Somebody wrote it anew since: it is made mine again, and all it covers is told.
			else {
				const columns = columnsApart(table, mine as Row, now);
				again.push({ ...row, was: mine, columns });
			}
		}
		for (const row of [...having("edited"), ...again])
			clashes.push(...(await editAgain(tables, row, put, at, checks)));
		if (isUndo && clashes.length > 0) throw new CannotKeep("changed_since");
		for (const row of goes.filter(isLate))
			await putOut(tables, row, goes, at, checks);
		for (const row of recorded)
			await setSnapshot(tables, row.mine as Row, checks.isUnknown);
		for (const { mine } of having("added").filter(isTransfer))
			await checkWhole(tables, mine as Row);
		const took = going && { took: going.took };
		return { outcome: { ok: true, value: {} }, clashes, ...took };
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

/** Whether a row may be deleted again for a kept deletion: not when it was changed since, as a newer edit is never destroyed. One that nobody here can read is not gone: another phone may put it back. */
async function mayTakeOut(
	tables: Tables,
	{ table, was }: SetAsideRow,
	checks: Checks,
): Promise<void> {
	const now = await tables.find(table, was as Row);
	if (!now && checks.isUnknown(table, was as Row))
		throw new CannotKeep("record_unreadable");
	if (now && columnsApart(table, now, was as Row).length > 0)
		throw new CannotKeep("changed_since");
}

async function takeOut(
	tables: Tables,
	{ table, was }: SetAsideRow,
	at: string,
): Promise<void> {
	const now = await tables.find(table, was as Row);
	if (!now) return;
	// Its own legs are out by now: any that is left was made since.
	const newer =
		table === "AssetAccount" &&
		(await tables.all("AccountLeg", { accountId: now.id })).length > 0;
	if (newer) throw new CannotKeep("changed_since");
	await remove(tables, table, now, at);
}

/** Takes a row out for the undo of a Keep, which looked at all of them first (undo-keep.ts). `all`: the others go too, and one that names this row lets go of it before. */
async function putOut(
	tables: Tables,
	{ table, rowId, was }: SetAsideRow,
	all: readonly SetAsideRow[],
	at: string,
	checks: Checks,
): Promise<void> {
	if (table === "BudgetMovement")
		await checkReversal(tables, was as Row, at, checks);
	const now = await tables.find(table, was as Row);
	if (!now) return;
	for (const other of all) {
		const columns = namedBy(other.table, other.was as Row).flatMap((ref) =>
			ref.table === table &&
			ref.id === rowId &&
			isOptional(other.table, ref.column)
				? [ref.column]
				: [],
		);
		if (columns.length === 0) continue;
		const none = emptied(columns);
		const row = { ...other.was, ...none };
		await tables.write(other.table, row, Object.keys(none), at);
	}
	await remove(tables, table, now, at);
}

async function remove(tables: Tables, table: Table, row: Row, at: string) {
	if (table === "AccountLeg") await typedLeg(tables, row, "delete", at);
	await tables.remove(table, row);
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
	/** By a row that is not there yet: the columns that were left empty for it. */
	const waiting = new Map<string, (() => Promise<unknown>)[]>();
	/** Whether this row can't go in before one that is on its way: a budget has a main envelope, and no envelope is without a budget. */
	function isAfter(name: string, seen: readonly string[] = []): boolean {
		const row = copies.get(name);
		const table = placeIn(name)[0] as Table;
		if (!row || seen.includes(name)) return false;
		return namedBy(table, row).some((ref) => {
			const to = nameOf(ref.table, String(ref.id));
			if (isOptional(table, ref.column)) return false;
			return under.has(to) || isAfter(to, [...seen, name]);
		});
	}

	return async function put(table: Table, given: Row): Promise<void> {
		if (await tables.find(table, given)) return;
		const name = `${table}:${given.id}`;
		const row = { ...(copies.get(name) ?? given) };
		under.add(name);
		const next: { table: string; copy: Row }[] = [];
		for (const ref of namedBy(table, row)) {
			const to = `${ref.table}:${ref.id}`;
			const copy = copies.get(to);
			const isLater = !!copy && isOptional(table, ref.column) && isAfter(to);
			if (under.has(to) || isLater) {
				const none = emptied([ref.column]);
				Object.assign(row, none);
				const whole = { ...row, ...copies.get(name) };
				const fill = () => tables.write(table, whole, Object.keys(none), at);
				waiting.set(to, [...(waiting.get(to) ?? []), fill]);
				if (copy && isLater) next.push({ table: ref.table, copy });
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
		if (table === "AccountLeg") await typedLeg(tables, row, "insert", at);
		for (const one of next) await put(one.table as Table, one.copy);
		for (const fill of waiting.get(name) ?? []) await fill();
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
	if (!now) throw missing(checks.isUnknown, table, row);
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
