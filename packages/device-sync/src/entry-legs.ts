// The legs of an expense or a transfer, and the entry itself: which goes with which.
import { wholesOf } from "./aside";
import type { Core } from "./core";
import { type Held, isUnread, type Merged } from "./held";
import { placeIn } from "./namers";
import { aboutIn, isGivenUp, type Payload } from "./records";
import { copyOf } from "./sealing";
import type { FullRow } from "./types";

type Row = FullRow["row"];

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
	 * too, and its account is asked about: the entry would move no money otherwise.
	 * Whoever has the deletions writes them on top of all of it. Not a leg that
	 * went by itself: its account is gone, or the entry was taken back and has
	 * another. `replaced`: what this phone had before this pull.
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
		const { table, times } = p;
		const mine = p.row as Row | undefined;
		if (!mine) return p;
		const isGone = wholesIn(p).some((id) => {
			const whole = now(id)?.p;
			return whole?.deleted === true && !isGivenUp(whole);
		});
		if (!isGone) return p;
		const { id, accountId = null } = mine;
		const check = table === "AccountLeg" && { check: true };
		return {
			...{ table, id, deleted: true, times, accountId },
			...check,
			...aboutIn(p),
		} as Payload;
	}

	return { bringLegs, goesWithItsWhole };
}
