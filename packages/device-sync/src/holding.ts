// Which rows this phone holds, and what can be said of them. Everything that
// ends a period, or starts on another vault, asks here and nowhere else: what a
// receipt comes to (`read`), what is set aside (`keepBeside`), what waits for the
// next vault (`leave`, and every `bind`). Whatever is held is then on the
// server's side, listed, or still held.
//
//   state      the feed (held.ts)     what the rows are
//   nothing    any, without a row     its cache was cleared, or nothing came yet
//   whole      complete               all of the vault: `knows` speaks for them
//   unsure     complete, unsure       all of it, with rows no head accounts for
//   headless   partial                shown under a head that nobody can read
//   cut_off    not complete           the first pages of a first pull, not shown
//   waiting    complete, fromStart    of a vault this phone left; the first pull
//                                     of the next sets aside what that lacks
//
// The pages of a first pull that never came to its end (`cut_off`) are the
// server's and not this phone's, as nobody was shown them. They count only when
// a period ended without an upload this phone knows of (`rowsOwn`): then they may
// be the last copy of it. What it knows of outlives a cleared cache (naming.ts,
// `noteHead`). A new phone, or one whose entry of the vault is gone, knows of
// none, and says so by listing none. Rows that were shown (`headless`) are its
// own, as in every other state.
//
// A server that is restored under either lets both go, as before (sync.ts,
// `notice`): half an expense may be among them, which nobody is to keep, and the
// phone's mark of the head says that the vault is another one.
//
// In any of them the records may carry the ids of another key set than the one
// this phone has by now, or it may have no keys at all. So a row goes by the row
// it is about, never by its record's id.
import type { WireRow } from "@retrospend/api-contract/protection-rows";
import { type Held, type HeldRecords, isOfBefore } from "./held";
import { nameOf } from "./namers";
import { withoutUnshownPictures } from "./pictures";
import { placeOf } from "./records";

export type Holding =
	| "nothing"
	| "whole"
	| "unsure"
	| "headless"
	| "cut_off"
	| "waiting";
type Source = Pick<HeldRecords, "records" | "feed">;

/**
 * Every row and deletion this phone holds, by the row it is about, in whatever
 * state. A leg that waits for its entry is as it was. A picture that no account
 * shows is none of them: a turn-off hands back none either.
 */
export function rowsHeld({
	records,
}: Pick<Source, "records">): Map<string, Held> {
	const all = [...records.values()].flatMap(({ had, ...held }) => {
		const one: Held = had ? { ...held, v: had.v, p: had.p } : held;
		const place = one.p && placeOf(one.p);
		if (!one.p || !place) return [];
		const { table, rowId } = place;
		const row = (one.p.row ?? null) as WireRow | null;
		return [{ name: nameOf(table, rowId), table, row, one }];
	});
	const shown = new Set<unknown>(
		withoutUnshownPictures(
			all.flatMap((x) => (x.row ? [{ ...x, row: x.row }] : [])),
		).map(({ name }) => name),
	);
	return new Map(
		all.flatMap(({ name, row, one }) =>
			row && !shown.has(name) ? [] : [[name, one]],
		),
	);
}

/** Those of them that are this phone's own when its period ends, or its key set is another one. `lacks`: the period ended without an upload it knows of. */
export const rowsOwn = (source: Source, lacks: boolean): Map<string, Held> =>
	holdingOf(source) === "cut_off" && !lacks ? new Map() : rowsHeld(source);

/** Whether it holds a version that it has no copy of and could not read: nobody here can say what that is. */
export const holdsUnread = ({ records }: Pick<Source, "records">): boolean =>
	[...records.values()].some(({ p }) => p === null);

export function holdingOf({ records, feed }: Source): Holding {
	const { complete, partial, unsure } = feed();
	if (rowsHeld({ records }).size === 0 && !holdsUnread({ records }))
		return "nothing";
	if (partial) return "headless";
	if (!complete) return "cut_off";
	if ([...records.values()].some(isOfBefore)) return "waiting";
	return unsure ? "unsure" : "whole";
}
