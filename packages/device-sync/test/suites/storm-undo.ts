/**
 * What the random rounds hold the undo of a Keep to, by the rows a phone shows
 * before and after it and by nothing the product says of them:
 *
 * - One that is told as done takes out what the choice put in, lists every row
 *   that went, and changes no other row: an expense typed since keeps its
 *   category. It leaves no half of an expense or a transfer. Right after the Keep all is as it was before it.
 * - One that is refused has a reason that can be seen in the rows: something
 *   else uses what the choice put in, somebody changed it, or nobody can read it.
 * - Nor may a Keep be refused without such a reason: its choice stays listed, and
 *   the person can do nothing but let go of it.
 */
import { recordSpec } from "@retrospend/api-contract/protection-inventory";
import type { WireRow } from "@retrospend/api-contract/protection-rows";
import { canonicalJson, type Json } from "@retrospend/crypto";
import { rowIdOf } from "../../src/records";
import type { SetAsideRow } from "../../src/types";
import type { SealedRow } from "../world";
import { MADE_AGAIN, STAMPS, UNTYPED } from "./storm-model";

type Row = SealedRow["row"];
type Shown = readonly SealedRow[];
type ByName = ReadonlyMap<string, SealedRow>;

/** A choice that was kept, and what the phone showed before and after. */
export interface KeptChoice {
	rows: readonly SetAsideRow[];
	before: Shown;
	after: Shown;
}

const short = (name: string) => name.replace(/(:.{4}).*/, "$1");
const nameOf = ({ table, row }: SealedRow) =>
	`${table}:${rowIdOf(table as SetAsideRow["table"], row as WireRow)}`;
const byName = (all: Shown): ByName =>
	new Map(
		all
			.filter(({ table }) => !MADE_AGAIN.includes(table))
			.map((one) => [nameOf(one), one]),
	);
const nameIn = ({ table, rowId }: SetAsideRow) => `${table}:${rowId}`;
const idIn = (name: string) => name.slice(name.indexOf(":") + 1);

const same = (a: unknown, b: unknown) =>
	canonicalJson((a ?? null) as Json) === canonicalJson((b ?? null) as Json);
/** The columns somebody typed in which two rows differ. */
function apart(table: string, a: Row, b: Row): string[] {
	const skip = [...STAMPS, ...(UNTYPED[table] ?? [])];
	return Object.keys(a).filter((c) => !skip.includes(c) && !same(a[c], b[c]));
}
const namesIn = ({ table, row }: SealedRow): string[] =>
	Object.entries(recordSpec(table as SetAsideRow["table"]).refs).flatMap(
		([column, to]) => (row[column] ? [`${to}:${row[column]}`] : []),
	);

/** Whether a row uses another, by however many rows between them. */
function reaches(is: ByName, from: string, to: string): boolean {
	const seen = new Set([from]);
	for (const name of seen) {
		const one = is.get(name);
		for (const next of one ? namesIn(one) : []) seen.add(next);
	}
	return seen.has(to);
}

/** The rows a Keep put in, as the phone showed it. */
const putIn = ({ before, after }: KeptChoice): string[] => {
	const had = byName(before);
	return [...byName(after).keys()].filter((name) => !had.has(name));
};
/** The rows of the choice that were lost, but for the ones that only came along with an earlier Keep of it: `wrongUndo` holds that mark to be true. */
export const chosenIn = ({ rows }: Pick<KeptChoice, "rows">) =>
	rows
		.filter(({ change, brought }) => change === "added" && !brought)
		.map(nameIn);

/** The ones it only changed, which it may have had to bring back first. */
export const changedIn = ({ rows }: Pick<KeptChoice, "rows">) =>
	rows.filter(({ change }) => change === "edited").map(nameIn);

/** What is wrong with an undo that was told as done, or null. */
export function wrongUndo(
	kept: KeptChoice,
	before: Shown,
	after: Shown,
	{
		listed,
		isAtOnce,
		isOthers,
		mayStay,
		isKept = () => false,
	}: {
		/** The choice as it is listed again. */
		listed: readonly SetAsideRow[];
		/** Nothing happened between the Keep and this. */
		isAtOnce: boolean;
		/** Another phone put this row there as well. */
		isOthers(rowId: string): boolean;
		/** A row that only came along is held by another choice, or records are missing. */
		mayStay(rowId: string): boolean;
		/** Another choice of this phone that stays kept has this row as a lost one. */
		isKept?(rowId: string): boolean;
	},
): string | null {
	const [had, has] = [byName(before), byName(after)];
	const again = new Set(listed.map(nameIn));
	const chosen = new Map(kept.rows.map((row) => [nameIn(row), row]));
	const [first, then] = [byName(kept.before), byName(kept.after)];
	for (const [name, { table, row }] of had) {
		const now = has.get(name)?.row;
		if (!now) {
			if (!again.has(name)) return `takes ${short(name)} and does not list it`;
			continue;
		}
		const choice = chosen.get(name);
		// What the Keep changed goes back, also in a row that only named the one it
		// deleted, unless somebody wrote over that since.
		const isKept = (c: string) =>
			(choice?.change === "added" || choice?.columns?.includes(c)) &&
			same(row[c], choice.mine?.[c]);
		const isAsBefore = (c: string) => {
			const [had, was] = [first.get(name)?.row, then.get(name)?.row];
			return !!had && !!was && same(row[c], was[c]) && same(now[c], had[c]);
		};
		// The row it deleted is back, in an entry that was on no screen then: one
		// that came back since, and lost it when the deletion was sent.
		const { refs } = recordSpec(table as SetAsideRow["table"]);
		const isNamedAgain = (c: string) => {
			const to = `${refs[c]}:${now[c]}`;
			const isDeleted = chosen.get(to)?.change === "removed";
			return !first.has(name) && !row[c] && isDeleted && !had.has(to);
		};
		const changed = apart(table, row, now).filter(
			(c) => !isKept(c) && !isAsBefore(c) && !isNamedAgain(c),
		);
		if (changed.length > 0) return `changes ${changed} of ${short(name)}`;
	}
	// What was there before the Keep may be back: what it deleted, also when that
	// was on no screen yet, a leg that went along without being named, and a day's
	// balance it changed, though a restore took that since.
	const wasThere = (name: string) =>
		chosen.get(name)?.change === "removed" ||
		(first.has(name) && (!then.has(name) || chosen.has(name)));
	for (const name of has.keys())
		if (!had.has(name) && !wasThere(name)) return `puts ${short(name)} in`;
	for (const [name, { table, row }] of had) {
		if (table !== "AccountLeg" || has.has(name)) continue;
		const of = row.transferId ? "Transfer" : "Expense";
		const whole = `${of}:${row.transferId ?? row.expenseId}`;
		// It had none before the Keep either.
		const wasWithout = first.has(whole) && !first.has(name);
		// Kept by itself as well, an entry stays with that, and its leg is listed.
		if (has.has(whole) && !wasWithout && !isKept(idIn(whole)))
			return `leaves ${short(whole)} without its leg`;
	}
	const lost = new Set(chosenIn(kept));
	const own = kept.rows.filter((row) => !row.brought).map(nameIn);
	for (const row of listed)
		if (!!row.brought === own.includes(nameIn(row)))
			return `marks ${short(nameIn(row))} wrongly`;
	for (const name of own)
		if (!again.has(name)) return `does not list ${short(name)}`;
	for (const name of putIn(kept)) {
		const isLeft = lost.has(name) && has.has(name);
		if (isLeft && !isOthers(idIn(name))) return `leaves ${short(name)}`;
	}
	if (!isAtOnce) return null;
	for (const [name, { table, row }] of first) {
		const now = has.get(name)?.row;
		// One an earlier Keep brought may go with the last that uses it.
		if (!now && !again.has(name)) return `leaves no ${short(name)}`;
		const other = now ? apart(table, row, now) : [];
		// The day keeps the newer record; what that says of the balance went back.
		if (other.some((c) => `${table}.${c}` !== "AssetSnapshot.recordedAt"))
			return `leaves ${short(name)} other than it was: ${other}`;
	}
	// With one that may stay all it uses does.
	const staying = new Set([...has.keys()].filter((x) => mayStay(idIn(x))));
	for (const name of staying) {
		const one = has.get(name);
		for (const next of one ? namesIn(one) : []) staying.add(next);
	}
	for (const name of has.keys())
		if (!first.has(name) && !staying.has(name)) return `leaves ${short(name)}`;
	return null;
}

/** Why a Keep may be refused, by the rows the phone shows and the ones it has copies of; null when nothing in them says so. */
export function reasonAgainstKeep(
	rows: readonly SetAsideRow[],
	now: Shown,
	{
		code,
		copies,
		isUnread,
	}: {
		code: string;
		/** The rows the choice carries along. */
		copies: Shown;
		/** Nothing goes over the record of this row, as it could not be read or is not the one the phone had, or nobody can say what became of the row. */
		isUnread(name: string, isShown: boolean): boolean;
	},
): string | null {
	const is = byName(now);
	const has = new Map([...byName(copies), ...is]);
	for (const { table, change, mine } of rows)
		if (change === "added" && mine) {
			const row = { table, row: mine };
			if (!has.has(nameOf(row))) has.set(nameOf(row), row);
		}
	// All it needs: an edited row itself, and whatever each names, by the copies.
	const needs = new Set(
		rows.flatMap(({ table, change, mine }) =>
			mine
				? namesIn({ table, row: mine }).concat(
						change === "edited" ? [nameOf({ table, row: mine })] : [],
					)
				: [],
		),
	);
	for (const name of needs) {
		const one = has.get(name);
		for (const next of one && !is.has(name) ? namesIn(one) : [])
			needs.add(next);
	}
	const isApart = (name: string) => !/^(User|ExchangeRate):/.test(name);
	const own = rows.map(nameIn);
	if (code === "record_unreadable") {
		// Also the account a deleted leg was in: its balance moves.
		const moved = rows.flatMap(({ table, was }) =>
			was ? namesIn({ table, row: was }) : [],
		);
		const all = [...own, ...needs, ...moved];
		const unread = all.find((x) => isUnread(x, is.has(x)));
		return unread ? `nobody can read ${short(unread)}` : null;
	}
	const edited = new Set(
		rows.flatMap((x) => (x.change === "edited" ? [nameIn(x)] : [])),
	);
	const days = rows.flatMap(({ table, change, mine }) =>
		table === "AssetSnapshot" && change !== "removed"
			? [`AssetAccount:${mine?.accountId}`]
			: [],
	);
	if (["not_found", "cannot_keep"].includes(code)) {
		const gone = [...needs].find(
			(name) =>
				isApart(name) &&
				// A change goes on the row, and a day's balance on the account, as it is.
				!(edited.has(name) || days.includes(name) ? is : has).has(name),
		);
		if (gone) return `${short(gone)} is nowhere`;
		// What it deletes is still in use, by a row the person did not let go.
		for (const [name, one] of is) {
			const used = namesIn(one).find((to) =>
				rows.some((x) => x.change === "removed" && nameIn(x) === to),
			);
			if (used && !own.includes(name))
				return `${short(name)} uses ${short(used)}`;
		}
		// Both sides of a transfer, or its money goes nowhere.
		for (const [name, { table, row }] of has) {
			if (
				table !== "Transfer" ||
				is.has(name) ||
				(!needs.has(name) && !own.includes(name))
			)
				continue;
			for (const id of [row.fromAccountId, row.toAccountId])
				if (
					id &&
					![...has.values()].some(
						(x) =>
							x.table === "AccountLeg" &&
							x.row.transferId === row.id &&
							x.row.accountId === id,
					)
				)
					return `${short(name)} has no leg in ${String(id).slice(0, 4)}`;
		}
		return null;
	}
	if (code === "changed_since") {
		for (const { table, rowId, change, was, mine } of rows) {
			const row = is.get(`${table}:${rowId}`)?.row;
			if (
				change === "removed" &&
				row &&
				was &&
				apart(table, was, row).length > 0
			)
				return `${short(`${table}:${rowId}`)} was changed since`;
			const legs = [...is.values()].filter(
				(x) => x.table === "AccountLeg" && x.row.id !== rowId,
			);
			if (change === "removed" && legs.some((x) => x.row.accountId === rowId))
				return "the account has a leg made since";
			if (
				change === "added" &&
				table === "AccountLeg" &&
				!row &&
				legs.some(
					(x) =>
						x.row.expenseId === mine?.expenseId &&
						x.row.transferId === mine?.transferId,
				)
			)
				return "the entry has another leg by now";
		}
		return null;
	}
	const isMove = rows.some(({ table }) => table === "BudgetMovement");
	return isMove ? "the budget says no" : null;
}

/** The rows of a choice and those they name, whose money it moves: the undo needs to read all of them. */
export const readBy = ({ rows }: Pick<KeptChoice, "rows">): string[] =>
	rows.flatMap((one) => {
		const row = one.mine ?? one.was;
		return [nameIn(one), ...(row ? namesIn({ table: one.table, row }) : [])];
	});

/** Why an undo may be refused, by the rows the phone shows; null when nothing in them says so. */
export function reasonAgainst(
	kept: KeptChoice,
	now: Shown,
	{
		code,
		isPartial,
		isOthers = false,
		standing = [],
		rots = false,
		isLater = false,
		isRestored = false,
		takenBack = [],
		isAlone = true,
	}: {
		code: string;
		/** The phone says that rows may be missing. */
		isPartial: boolean;
		/** The other phone kept some of these rows too, which writes them anew. */
		isOthers?: boolean;
		/** The other Keeps of this phone that stand. */
		standing?: readonly KeptChoice[];
		/** The disk of the server is failing, so two halves may be lost apart. */
		rots?: boolean;
		/** It was refused when it was sent, and what was done after it has run by now. */
		isLater?: boolean;
		/** The server was restored since the Keep, so two halves may have come back by two Keeps. */
		isRestored?: boolean;
		/** The Keeps of this phone that were taken back since: they may have been in the way then. */
		takenBack?: readonly KeptChoice[];
		/** Nobody wrote while it was kept. Otherwise a row that came in then may be anybody's. */
		isAlone?: boolean;
	},
): string | null {
	const is = byName(now);
	const was = byName(kept.after);
	const chosen = new Set(chosenIn(kept));
	if (isLater && [...chosen].some((name) => !is.has(name) && was.has(name)))
		return "a later write took it out";
	// It is there again by now, by a Keep that ran after it.
	if (isLater && isRestored && code === "not_found")
		if (changedIn(kept).length > 0)
			return "a restore had taken what it changed";
	if (code === "record_unreadable") return isPartial ? "unreadable" : null;
	const own = kept.rows.map(nameIn);
	// A Keep that came to nothing when it ran again has no undo.
	if (own.every((name) => !is.has(name) === !byName(kept.before).has(name)))
		if (own.some((name) => is.has(name) !== was.has(name)))
			return "the keep did not go through";
	if (code === "still_used") {
		// One it changed may be one it had to bring back: it was gone by then, or a
		// later restore took it.
		const had = byName(kept.before);
		const back = changedIn(kept).filter((x) => isRestored || !had.has(x));
		for (const name of back) chosen.add(name);
		const isTorn = rots || isRestored || back.length > 0;
		const wantedIn = (k: KeptChoice) => [...chosenIn(k), ...changedIn(k)];
		const others = new Set(standing.flatMap(wantedIn));
		// A Keep that has both, or only changed the row, can be taken back first, and
		// then neither is in the way.
		const isStuck = (name: string, used: string) =>
			reaches(is, used, name) &&
			standing
				.filter((k) => wantedIn(k).includes(name))
				.every((k) => {
					const put = chosenIn(k);
					return put.includes(name) && !put.includes(used);
				});
		// What a chosen row names, by however many between them.
		const isNamed = (name: string) =>
			own.some((of) => of === name || reaches(was, of, name));
		const brought = new Set(
			putIn(kept).filter((name) => isAlone || isNamed(name)),
		);
		for (const { rows } of takenBack)
			for (const { table, mine } of rows) {
				const row = mine && { table, row: mine };
				const used = row && namesIn(row).find((to) => chosen.has(to));
				if (used) return `${short(nameOf(row))} used ${short(used)}`;
			}
		for (const [name, one] of is) {
			// One the Keep found there is not its own, and stays: a leg that went back
			// by itself while nobody could read its entry.
			if (chosen.has(name) && !had.has(name)) continue;
			// It came along, so it goes with what it uses.
			if (brought.has(name) && !others.has(name)) continue;
			const used = namesIn(one).find((to) => chosen.has(to) && is.has(to));
			// Two that use each other would keep each other for good.
			const isRing = used && others.has(name) && isStuck(name, used);
			if (used && (!isRing || isTorn))
				return `${short(name)} uses ${short(used)}`;
		}
		return null;
	}
	for (const row of kept.rows) {
		const [now, then] = [is.get(nameIn(row))?.row, was.get(nameIn(row))?.row];
		if (!now !== !then) return `${short(nameIn(row))} came or went since`;
		if (now && then && apart(row.table, then, now).length > 0)
			return `${short(nameIn(row))} was changed since`;
		// Somebody wrote it once more, and it says the same.
		const isTouched = now && then && !same(then.updatedAt, now.updatedAt);
		if (isTouched && code === "changed_since")
			return `${short(nameIn(row))} was written since`;
	}
	if (isOthers && code === "changed_since")
		return "the other phone kept it too";
	// What it deleted, or changed, names a row that is gone since.
	const first = byName(kept.before);
	const needs = kept.rows.flatMap((row) => {
		// By the choice itself when it was kept before the phone showed the row.
		const shown = first.get(nameIn(row));
		const had = shown ?? (row.was && { table: row.table, row: row.was });
		const names = had && row.change !== "added" ? namesIn(had) : [];
		// What the choice took out comes back with it, unless it was gone by then.
		return names.filter((to) => !own.includes(to) || (shown && !first.has(to)));
	});
	const gone = needs.find(
		(to) => !/^(User|ExchangeRate):/.test(to) && !is.has(to),
	);
	if (gone) return `${short(gone)} is gone since`;
	// Money that was moved may have been moved on.
	const isMove = kept.rows.some(({ table }) => table === "BudgetMovement");
	return isMove && code !== "changed_since" ? "the budget says no" : null;
}
