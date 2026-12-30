// The legs of an expense or a transfer. A leg never counts without its entry, and
// an entry has exactly the legs of its amount. The database holds to that where
// both are rows; here each is a record of its own, which a disk can damage and a
// restore bring back alone. So it is held to again wherever one of them moves by
// itself:
//
//   a leg is there, its entry was deleted          it goes (`legsAmiss`)
//   an entry goes back over its deletion           its deleted leg does too
//                                                  (`bringLegs`, `legsAmiss`)
//   a leg goes back, its entry was deleted         it goes as well (`goesWithItsWhole`)
//   a deleted leg is lost, the deletion of its     the leg waits for that, and is not
//   entry waits to go back                         asked about alone (`waitsWithEntry`)
//   an entry is made again by the undo of its      the leg that was there without it
//   deletion                                       gives way (`legsBefore`)
//
// The first two move the money as the app does. Where a copy of a leg goes over what
// nobody could read, nobody can say what the account holds: it is asked about
// (mend.ts, `askBalances`). A leg whose entry was given up, or can't be read, stays:
// another phone may still put the entry back.
import { dec } from "@retrospend/domain/precise-decimal";
import { wholesOf } from "./aside";
import type { Core } from "./core";
import { type Held, isUnread, type Merged } from "./held";
import { tablesOf } from "./keep-tables";
import { mendedIn } from "./mended";
import { nameOf, placeIn } from "./namers";
import { aboutIn, isGivenUp, type Payload } from "./records";
import { copyOf } from "./sealing";
import type { DeviceDb, FullRow, RowChange, SetAsideRow } from "./types";

type Row = FullRow["row"];

/** Somebody deleted it. One that was given up may come back. */
const isDeletion = (p: Payload | null | undefined): boolean =>
	p?.deleted === true && !isGivenUp(p);

/**
 * Whether the loss of a leg's deletion is none to ask about: the server's record of
 * its entry can't be read, and this phone's copy of that is a deletion too. When it
 * goes back the leg goes with it. When somebody puts the entry back instead, the
 * deletion of the entry is lost, and that is asked about, for both.
 */
export const waitsWithEntry = (
	{ table, change, mine, was }: SetAsideRow,
	now: (table: string, rowId: string) => Held | null | undefined,
): boolean =>
	table === "AccountLeg" &&
	change === "removed" &&
	wholesOf({ table, mine, was }).some((name) => {
		const entry = now(...placeIn(name));
		return !!entry && isUnread(entry) && isDeletion(entry.p);
	});

/** Whether this very version was put back from a copy. */
const isPutBack = ({ v, p }: Held): boolean => mendedIn(p)?.at === v;

/**
 * The legs that are not where their entry is, as losses to be kept: one that is
 * there although the deletion of its entry stands, and one that was deleted with an
 * entry that was put back since (`bringLegs`). They go out and in as any others do,
 * with their money (core.ts, `mendLegs`). Not while the account waits, as nothing
 * may be written over it. A few at a time, for one upload.
 */
export function legsAmiss(
	records: ReadonlyMap<string, Held>,
	idOf: (table: string, rowId: string) => string,
): SetAsideRow[] {
	const [gone, back] = [new Set<string>(), new Set<string>()];
	for (const { v, p, bad, fix, ...one } of records.values()) {
		if (!p || (bad && fix !== "put_back")) continue;
		const { id, row, table } = p as { table: string; id: string; row?: Row };
		if (isDeletion(p)) gone.add(nameOf(table, id));
		else if (row && (fix === "put_back" || isPutBack({ v, p, ...one })))
			back.add(nameOf(table, String(row.id)));
	}
	const amiss: SetAsideRow[] = [];
	for (const [record, { p, had, bad, fix }] of records) {
		if (p?.table !== "AccountLeg" || bad || fix === "put_back") continue;
		const was = (p.row as Row | undefined) ?? null;
		const mine = was ? null : ((had?.p.row as Row | undefined) ?? null);
		const leg = was ?? mine;
		const row = { table: "AccountLeg", mine, was } as const;
		const where = was ? gone : back;
		if (!leg || !wholesOf(row).some((name) => where.has(name))) continue;
		const account = records.get(idOf("AssetAccount", String(leg.accountId)));
		if (account?.bad) continue;
		const change = was ? "removed" : "added";
		const rowId = String(leg.id);
		amiss.push({ ...row, record, rowId, change, madeAt: [] });
	}
	return amiss.slice(0, 50);
}

/**
 * Whether nobody can say what the budget counts of the account of such a leg: the
 * units of a transfer are in its own row, and went or came with that alone.
 */
export function isMiscounted(
	{ mine, was }: SetAsideRow,
	account: Held | undefined,
	transfer: Held | undefined,
): boolean {
	const { transferId } = (mine ?? was) as Row;
	const units = [
		(account?.p?.row as Row | undefined)?.countedUnits,
		(transfer?.p?.row as Row | undefined)?.countedFromUnits,
		(transfer?.p?.row as Row | undefined)?.countedToUnits,
	];
	return !!transferId && units.some((n) => !dec(String(n ?? 0)).isZero());
}

/** The legs that were there without their entry before these changes made it, with a leg of its own: of an entry that was given up, or lost with its leg left behind. */
export async function legsBefore(
	db: DeviceDb,
	changes: readonly RowChange[],
): Promise<RowChange[]> {
	const isMade = ({ before, after }: RowChange) => !before && !!after;
	const made = new Map(
		changes
			.filter(isMade)
			.map((c): [string, Row] => [nameOf(c.table, c.id), c.after as Row]),
	);
	const found = new Map<string, RowChange>();
	for (const { table, after } of changes.filter(isMade)) {
		const { expenseId, transferId } = after as Row;
		if (table !== "AccountLeg" || !(expenseId || transferId)) continue;
		const [entry, where] = expenseId
			? [nameOf("Expense", String(expenseId)), { expenseId }]
			: [nameOf("Transfer", String(transferId)), { transferId }];
		if (!made.has(entry)) continue;
		for (const before of await tablesOf(db).all("AccountLeg", where)) {
			const id = String(before.id);
			if (!made.has(nameOf("AccountLeg", id)))
				found.set(id, { table: "AccountLeg", id, before, after: null });
		}
	}
	return [...found.values()];
}

const NOTHING_REPLACED: Pick<Merged, "replaced" | "own"> = {
	replaced: new Map(),
	own: new Map(),
};

export function createEntryLegs(core: Core) {
	const { held, idOf } = core;

	/** The records of the rows this one is part of. */
	const wholesIn = ({ table, row }: Payload): string[] =>
		wholesOf({
			table: table as "AccountLeg",
			mine: row as Row,
			was: null,
		}).map((name) => idOf(...placeIn(name)));

	/**
	 * The other way round: when nobody here can read what became of an entry, a
	 * leg of it that was deleted keeps what this phone had. Once the entry goes
	 * back from this phone's copy, by itself or at the person's word, the leg does
	 * too: the entry would move no money otherwise. Whoever has the deletions writes
	 * them on top of all of it. Not a leg that went by itself: its account is gone, or
	 * the entry was taken back and has another. `replaced`: what this phone had before
	 * this pull.
	 *
	 * Its money comes back with it where the deletion had taken that out (`legsAmiss`),
	 * once the entry is there. Where nobody can read the deletion, or it says that
	 * nobody took the money out, a copy of the leg goes back and the account is asked
	 * about.
	 */
	function bringLegs(
		changed: Merged["changed"],
		{ replaced, own }: Pick<Merged, "replaced" | "own"> = NOTHING_REPLACED,
	): void {
		const now = (id: string) =>
			(changed.has(id) ? changed.get(id) : held.records.get(id)) ?? undefined;
		for (const [id, p] of replaced) {
			const has = changed.get(id);
			if (p.table !== "AccountLeg" || !p.row || !has?.p?.deleted) continue;
			// `p` is the content of this one, whichever it is.
			const before = own.get(id) ?? held.records.get(id);
			const from = copyOf(core.p, before);
			if (!before || !from) continue;
			changed.set(id, { ...has, had: { v: before.v, p, own: from } });
		}
		for (const id of new Set([...held.records.keys(), ...changed.keys()])) {
			const is = now(id);
			if (!is?.had || !is.p?.deleted) continue;
			const { had, ...leg } = is;
			const wholes = wholesIn(had.p).map(now);
			const goesBack = wholes.some((w) => w?.fix === "put_back" && !!w.p?.row);
			const row = had.p.row as Row;
			const account = now(idOf("AssetAccount", String(row.accountId)));
			const isApart = () =>
				account?.p?.deleted === true || hasOther(row, changed);
			const isMoved = !leg.bad && !is.p.check && !account?.bad;
			const isIn = wholes.some((w) => !!w?.p?.row && !w.bad && isPutBack(w));
			if (isMoved && (goesBack || isIn) && !isApart()) continue;
			if (goesBack && !isApart()) {
				const theirs = leg.theirs ?? is.p;
				const { s, seal } = leg;
				changed.set(id, { ...had, s, seal, theirs, fix: "put_back" });
			} else if (goesBack || !wholes.some((w) => isUnread(w) && !!w?.p?.row))
				changed.set(id, leg);
		}
	}
	/** Whether an entry has another leg for the same account. */
	const hasOther = (
		{ id, accountId, expenseId, transferId }: Row,
		changed: Merged["changed"],
	) =>
		[...new Map([...held.records, ...changed]).values()].some((r) => {
			const p = r?.p;
			const row = p?.table === "AccountLeg" && (p.row as Row | undefined);
			return (
				!!row &&
				row.id !== id &&
				row.accountId === accountId &&
				row.expenseId === expenseId &&
				row.transferId === transferId
			);
		});

	/**
	 * A part of a row somebody deleted since is deleted too, as the database would
	 * have done. It still says whose balance it moved, and that nobody took it out
	 * of that (`check`).
	 */
	function goesWithItsWhole(
		p: Payload,
		now: (id: string) => Held | undefined,
	): Payload {
		if (!p.row) return p;
		const isGone = wholesIn(p).some((id) => {
			return isDeletion(now(id)?.p);
		});
		if (!isGone) return p;
		const { table, times } = p;
		const { id, accountId = null } = p.row as Row;
		const check = table === "AccountLeg" && { check: true };
		return {
			...{ table, id, deleted: true, times, accountId },
			...check,
			...aboutIn(p),
		} as Payload;
	}

	return { bringLegs, goesWithItsWhole };
}
