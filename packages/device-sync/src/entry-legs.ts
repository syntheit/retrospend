// The legs of an expense or a transfer. A leg never counts without its entry, and
// an entry has exactly the legs of its amount. The database holds to that where
// both are rows; here each is a record of its own, which a disk can damage and a
// restore bring back alone. So it is held to again wherever one of them moves by
// itself:
//
//   a leg is there, its entry was deleted          it goes (`legsAmiss`)
//   an entry goes back over its deletion           its deleted leg follows
//                                                  (`bringLegs`, `legsAmiss`)
//   a leg goes back, its entry was deleted         it goes as well (`goesWithItsWhole`)
//   a deleted leg is lost, the deletion of its     the leg waits for that, and is not
//   entry waits to go back                         asked about alone (`waitsWithEntry`)
//   an entry is made again by the undo of its      the leg that was there without it
//   deletion                                       gives way (`legsBefore`)
//
// A phone never moves a balance by itself without the question: whatever takes a leg
// out or brings one back puts it on the account in the same upload (`check`), and an
// entry that goes back does that before its leg follows. The undo is the person's own
// word, and exact. A leg whose entry can't be read stays, and so does one whose entry
// the person gives up, as another phone may still put that back: that asks as well.
import { timesOf, wholesOf } from "./aside";
import type { Core } from "./core";
import { ROW } from "./edits";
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

/** A leg that is not where its entry is: there without it, or away from one that went back. */
export interface AmissLeg {
	row: Row;
	isThere: boolean;
	/** The account holds what a person said since the leg last changed, or nobody can say that it counts the leg: then only the leg goes. */
	keepsBalance: boolean;
}
/** A few at a time, for one upload. What becomes of them: core.ts, `mendLegs`. */
export function legsAmiss(records: ReadonlyMap<string, Held>): AmissLeg[] {
	const [gone, there] = [new Set<string>(), new Set<string>()];
	/** When a balance was typed or told right last, by account. Every other edit of an account records its balance too, and nobody can tell them apart: that asks beside it. */
	const said = new Map<unknown, string>();
	const unsure = new Set<unknown>();
	const say = (account: unknown, at: unknown) => {
		if (String(at ?? "") > (said.get(account) ?? ""))
			said.set(account, String(at));
	};
	for (const { p, bad, fix } of records.values()) {
		if (!p || (bad && fix !== "put_back")) continue;
		const row = p.row as Row | undefined;
		if (row) there.add(nameOf(String(p.table), String(row.id)));
		else if (isDeletion(p)) gone.add(nameOf(String(p.table), String(p.id)));
		if (p.table === "AssetSnapshot") say(row?.accountId, row?.recordedAt);
		if (p.table === "AssetAccount") say(row?.id, timesOf(p)?.said);
		// A copy that went back, and nobody vouched for it since.
		if (row && p.check === true && mendedIn(p)) unsure.add(row.id);
	}
	const amiss: AmissLeg[] = [];
	for (const { p, had, bad, fix } of records.values()) {
		if (p?.table !== "AccountLeg" || bad || fix === "put_back") continue;
		const isThere = !!p.row;
		const leg = isThere ? p : had?.back && had.p;
		const row = leg && (leg.row as Row);
		const where = isThere ? gone : there;
		if (!row || !entriesOf(row).some((name) => where.has(name))) continue;
		const isSaid = (said.get(row.accountId) ?? "") > (timesOf(p)?.[ROW] ?? "");
		const keepsBalance =
			isSaid || mendedIn(p) !== null || unsure.has(row.accountId);
		amiss.push({ row, isThere, keepsBalance });
	}
	return amiss.slice(0, 50);
}
/** The names of the rows a leg is part of. */
const entriesOf = (row: Row) =>
	wholesOf({ table: "AccountLeg", mine: row, was: null });

/** Puts it where its entry is; the database moves the money, unless the balance stays. */
export async function mendLeg(
	db: DeviceDb,
	{ row, isThere, keepsBalance }: AmissLeg,
): Promise<void> {
	const leg = { table: "AccountLeg" as const, id: String(row.id), row };
	if (keepsBalance) isThere ? db.unload([leg]) : db.load([leg]);
	else if (isThere) await tablesOf(db).remove(leg.table, row);
	else await tablesOf(db).create(leg.table, row);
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

export const NOTHING_REPLACED: Pick<Merged, "replaced" | "own"> = {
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
	 * back from this phone's copy, by itself or at the person's word, the leg is to
	 * follow (`back`), and until then the entry moves no money. So its account is asked
	 * about: answers those. The leg waits however the entry is changed since, until
	 * the person answered. Not a leg that went by itself: its account is gone, or the
	 * entry was taken back and has another. `replaced`: what this phone had before
	 * this pull.
	 */
	function bringLegs(
		changed: Merged["changed"],
		{ replaced, own }: Pick<Merged, "replaced" | "own">,
	): Set<string> {
		const asks = new Set<string>();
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
			// The person gives its entry up: it is on no screen then, and still counts.
			if (is?.p?.row && is.p.table === "AccountLeg")
				if (wholesIn(is.p).some((e) => now(e)?.fix === "give_up"))
					asks.add(idOf("AssetAccount", String((is.p.row as Row).accountId)));
			if (!is?.had || !is.p?.deleted) continue;
			const { had, ...leg } = is;
			const entries = wholesIn(had.p).map(now);
			const row = had.p.row as Row;
			const accountId = idOf("AssetAccount", String(row.accountId));
			const account = now(accountId);
			const goesBack = entries.some((e) => e?.fix === "put_back" && !!e.p?.row);
			const isThere = entries.some((e) => !!e?.p?.row && !e.bad);
			const isAnswered = had.back && !account?.p?.check;
			const isApart = () =>
				account?.p?.deleted === true || hasOther(row, changed);
			const follows = goesBack || (had.back && isThere && !isAnswered);
			if (follows && !isApart()) {
				if (goesBack) asks.add(accountId);
				changed.set(id, { ...is, had: { ...had, back: true } });
			} else if (goesBack || !entries.some((e) => isUnread(e) && !!e?.p?.row))
				changed.set(id, leg);
		}
		return asks;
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
