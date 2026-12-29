// When the server went back: it was restored, or another phone went on from
// where a restored server left it. Its rows are the confirmed ones from then
// on. What this phone has and they lack is put aside first (aside.ts), in the
// durable store, so a crash in between finds the same again.
import {
	toWireRow,
	type WireRecord,
} from "@retrospend/api-contract/protection-rows";
import { keepKeyOf } from "./action-log";
import {
	type Aside,
	choicesOf,
	lostOf,
	mayBeOld,
	parentsOf,
	timesOf,
	wholesOf,
} from "./aside";
import type { Core } from "./core";
import { copiesOf, entriesOf } from "./counted";
import { ROW } from "./edits";
import {
	type Held,
	isApart,
	isForgottenBy,
	isInDoubt,
	isOfBefore,
	isUnread,
	type Merged,
	onServer,
	sameContent,
} from "./held";
import { rowsOwn } from "./holding";
import { mendedIn } from "./mended";
import { nameOf, placeIn } from "./namers";
import { type Payload, placeOf, rowIdOf } from "./records";
import { copyOf, hasSeen, knewOf, NO_SEALING, seenOnServer } from "./sealing";
import type { FullRow, SetAsideRow } from "./types";

type Row = FullRow["row"];
/** This phone's rows, and how each is named in them. */
interface Side {
	held: ReadonlyMap<string, Held>;
	nameOf(table: string, rowId: string): string;
}
declare const looked: unique symbol;
/** All that this phone holds was held against the server's rows, and what they lack of it is set aside. Only `keepBeside` makes one. */
export interface LookedAt {
	readonly [looked]: true;
	/** Which end that was for. */
	end: string;
}

/** Whether the server has no such row any more; of one it has in a version nobody could read, nobody knows. */
const isGone = (now: Held | null | undefined): boolean =>
	!now ||
	now.bad === "missing" ||
	(!isUnread(now) && !(now.theirs ?? now.p)?.row);

export function createRestore(core: Core) {
	const { host, log, held, idOf, idOfHead } = core;

	/** What this phone has: the content it accepted, whatever the server says now. */
	const vaultOfNow: Side = { held: held.records, nameOf: idOf };
	/** The entries in these payloads, by account. */
	const entriesIn = (payloads: Iterable<Payload | null | undefined>) =>
		entriesOf(
			[...payloads].flatMap((p) =>
				p?.row ? [{ table: p.table, row: p.row as Row }] : [],
			),
		);

	/**
	 * With the parts of its rows that this phone holds and the server lacks,
	 * however they went: an expense kept without its leg, or a leg whose expense
	 * nobody was shown, would be half of one.
	 */
	function withParts(
		lost: readonly SetAsideRow[],
		now: (record: string) => Held | null | undefined,
		mine: Side["held"],
	): SetAsideRow[] {
		const all = [...lost];
		const listed = new Set(lost.map((r) => r.record));
		// Grows while it is walked: a part may have parts of its own.
		for (const row of all) {
			if (row.change !== "added") continue;
			const name = `${row.table}:${row.rowId}`;
			const wholes = wholesOf(row);
			for (const [id, { p: own, had }] of mine) {
				// A deleted leg as well, while nobody can read what became of its entry.
				const p = own?.row ? own : had?.p;
				if (!p?.row || listed.has(id) || !isGone(now(id))) continue;
				const other = lostOf(id, p, null, true);
				if (other?.change !== "added") continue;
				const isPart = wholesOf(other).includes(name);
				if (!isPart && !wholes.includes(`${other.table}:${other.rowId}`))
					continue;
				listed.add(id);
				all.push(other);
			}
		}
		return all;
	}

	/** With what this phone's copy says of the versions before it, for the word on the choice. */
	function withSeen(
		row: SetAsideRow,
		now: (record: string) => Held | null | undefined,
		mine: Side["held"],
	): SetAsideRow {
		const seen = row.seen ?? copyOf(core.p, mine.get(row.record))?.seen ?? [];
		const known = new Set(seenOnServer(core.p, now(row.record)));
		return { ...row, seen: seen.filter((pair) => !known.has(pair)) };
	}

	const nowIn =
		({ changed }: Merged) =>
		(id: string) =>
			changed.has(id) ? changed.get(id) : held.records.get(id);

	/**
	 * The name of a choice. The same loss found again after a crash has the same
	 * one, in whatever order the records are held by then. Not once it was kept
	 * and that was sent: a server restored to and fro loses the same rows from the
	 * same head again, and the journal takes a name it knows for one that is on
	 * its way back (action-log.ts), so nobody would be told.
	 */
	function choiceName(before: Payload, rows: readonly SetAsideRow[]): string {
		const sorted = rows
			.map(({ seen: _seen, ...row }) => row)
			.sort((a, b) => (a.record < b.record ? -1 : 1));
		let id = core.print({ before, rows: sorted as unknown as Payload[] });
		while (log.entries.get(keepKeyOf(id))?.sentAt) id = core.print({ id });
		return id;
	}

	/** Whether a choice lists the loss of this row already: by the row and its content, whichever end it was found at. */
	const isListedIn = ({ rows }: Aside, lost: SetAsideRow): boolean =>
		rows.some(
			(r) =>
				r.table === lost.table &&
				r.rowId === lost.rowId &&
				r.change === lost.change &&
				sameContent(r.mine as Payload | null, lost.mine as Payload | null) &&
				(lost.columns ?? []).every((c) => r.columns?.includes(c)),
		);
	/** A choice of the end of a period that another one lists whole goes, so each loss is asked about once: it may have been listed while protection was off, and the rows did not go before it was on again. */
	async function dropListedTwice(): Promise<void> {
		for (const one of log.asides())
			if (
				one.ended &&
				!one.undone &&
				log
					.asides()
					.some(
						(other) =>
							other.id !== one.id &&
							one.rows.every((lost) => isListedIn(other, lost)),
					)
			)
				await log.dropAside(one.id);
	}

	/** `others`: the records the pull gave, this phone's own ones or not. `ended`: the period is over (keepBeside). */
	async function putAside(
		found: readonly SetAsideRow[],
		now: (record: string) => Held | null | undefined,
		others: Iterable<string>,
		ended?: { end: string; side: Side },
	): Promise<void> {
		if (found.length === 0) return;
		const { held: own, nameOf: named } = ended?.side ?? vaultOfNow;
		const lost = withParts(found, now, own).map((row) =>
			withSeen(row, now, own),
		);
		const mineOf = (table: string, id: string) =>
			own.get(named(table, id))?.p?.row as Row | undefined;
		const mine = {
			account: (id: string) => mineOf("AssetAccount", id),
			// What its accounts hold is without the ones that wait.
			entries: entriesIn(
				[...own.values()].flatMap(({ p, part }) => (part ? [] : [p])),
			),
		};
		const theirsOf = (record: string) => {
			const has = now(record);
			return isGone(has) ? undefined : onServer(has ?? undefined);
		};
		const theirs = {
			account: (id: string) =>
				theirsOf(named("AssetAccount", id))?.row as Row | undefined,
			entries: entriesIn(
				[...new Set([...own.keys(), ...others])].map(theirsOf),
			),
		};
		const end = ended?.end;
		const before = end ? { end } : (held.records.get(idOfHead())?.p ?? {});
		// Not before what the server has of these rows by now, whatever this phone's
		// clock says: only what is written after that was done by somebody who saw it.
		let at = new Date(host.now()).toISOString();
		for (const { record } of lost) {
			const has = now(record);
			const then = timesOf(has?.theirs ?? has?.p ?? null)?.[ROW] ?? "";
			if (then > at) at = then;
		}
		for (const rows of choicesOf(lost)) {
			const parents = parentsOf(rows, mineOf, mine.entries);
			const asks = parents.flatMap(({ table, id }) => {
				const has = own.get(named(table, id));
				return has && isInDoubt(has) ? [id] : [];
			});
			// What waited for this vault is of a period that ended (holding.ts).
			const isEnded =
				!!end ||
				rows.some(({ record }) => {
					const one = held.records.get(record);
					return one?.v === 0 && one.s === 0;
				});
			const aside: Aside = {
				id: choiceName(before, rows),
				at,
				rows,
				parents,
				counts: copiesOf(rows, parents, lost, mine, theirs),
				...(isEnded && { ended: true }),
				...(asks.length > 0 && { asks }),
			};
			await log.setAside(aside);
		}
		await dropListedTwice();
	}

	/**
	 * What whoever wrote a newer version had not seen: written by a phone that had
	 * an older copy, or by this one over a copy from before a restore. The version
	 * itself says it (sealing.ts, `hasSeen`), also of a copy somebody put back. Where
	 * it can't tell, the times do, but for the records in `silent`.
	 */
	function lostUnder(
		{ changed, replaced, own }: Merged,
		silent?: ReadonlySet<string>,
	): SetAsideRow[] {
		const head = idOfHead();
		return [...replaced].flatMap(([id, mine]) => {
			const now = changed.get(id);
			if (id === head || !now || now.bad) return [];
			// Or what the server has, that this phone's copy goes over.
			const isTheirs = mine === now.theirs;
			const before = own.get(id) ?? held.records.get(id);
			const seen = isTheirs
				? seenOnServer(core.p, now)
				: (copyOf(core.p, before)?.seen ?? []);
			const knew = isTheirs
				? hasSeen(copyOf(core.p, now)?.seen ?? [], seen)
				: knewOf(core.p, now, seen);
			// A deletion of no known age is asked about by everybody who has the row.
			const isSeen = knew && !mayBeOld(now.p, now.v);
			if (isSeen || (knew === null && silent?.has(id))) return [];
			// The versions of a new period begin at 1 again. Of a row with more than 32
			// before, none is in both lists then, and the times would hide the loss.
			const sure = knew === false || isOfBefore(held.records.get(id));
			const row = lostOf(id, mine, now.p, sure, now.v);
			return row ? { ...row, seen } : [];
		});
	}

	/**
	 * The records whose times say nothing where the lists don't either: a copy that
	 * went back is as old as it was, on purpose. What its gap covers is asked about
	 * all the same (mend.ts, `closeGaps`), and so is what waited for a word.
	 */
	const silentIn = (
		{ changed }: Merged,
		told: ReadonlyMap<string, Payload>,
	): Set<string> =>
		new Set(
			[...changed].flatMap(([id, now]) =>
				!told.has(id) && now && mendedIn(now.p)?.at === now.v ? [id] : [],
			),
		);

	/** What this phone had of the records that waited for a word on a restore, and that somebody wrote anew before there was one: nobody asked about them yet. */
	const waitedUnder = ({ replaced }: Merged): [string, Payload][] =>
		[...replaced].filter(([id]) => {
			const was = held.records.get(id);
			return !!was && isApart(was);
		});

	/**
	 * Takes the server's copy of every record it went back on, into `merged`.
	 * `anyway`: at the person's word, of a vault that does not add up. What the
	 * server gives next is then taken whatever its version.
	 */
	async function adopt(
		merged: Merged,
		{ anyway }: { anyway?: true } = {},
	): Promise<void> {
		const { changed } = merged;
		const now = nowIn(merged);
		const head = idOfHead();
		const lost = lostUnder(merged);
		const taken = new Map<string, Held | null>();
		for (const id of new Set([...held.records.keys(), ...changed.keys()])) {
			const record = changed.has(id) ? changed.get(id) : held.records.get(id);
			// A cleared phone has only the mark of its head: the person decides.
			const isMark = anyway && id === head && record?.theirs;
			if (!record || !(isApart(record) || isMark)) continue;
			const { s, p, theirs, seal } = record;
			if (theirs && isForgottenBy(theirs, p)) {
				const own = copyOf(core.p, record);
				taken.set(id, { v: 0, s, seal, own, p, theirs, fix: "put_back" });
				continue;
			}
			// The row it waited for is there again since, by somebody's undo.
			const isOver =
				record.part === true &&
				!isWithGoneWhole(
					{ table: p?.table as string, mine: p?.row as Row },
					now,
				);
			const seen = copyOf(core.p, record)?.seen ?? [];
			const isLost = id !== head && !isOver && !knewOf(core.p, record, seen);
			const row = isLost && p && lostOf(id, p, theirs ?? null, true, s);
			if (row) lost.push({ ...row, seen });
			const v = anyway ? 0 : s;
			taken.set(id, theirs ? { v, s, seal, own: null, p: theirs } : null);
		}
		await putAside(
			lost,
			(id) => (taken.has(id) ? taken.get(id) : nowIn(merged)(id)),
			changed.keys(),
		);
		for (const [id, record] of taken) changed.set(id, record);
	}

	/**
	 * Whether a row this is part of is one this phone still has and the server has
	 * not. Of a row the server has, the missing part was deleted by itself, by
	 * somebody who saw the row: an account took its legs along, or the row was
	 * deleted and taken back with a new leg.
	 */
	function isWithGoneWhole(
		{ table, mine }: { table: string; mine: Row },
		now: (record: string) => Held | null | undefined,
	): boolean {
		return wholesOf({ table: table as "AccountLeg", mine, was: null }).some(
			(name) => {
				const whole = now(idOf(...placeIn(name)));
				return !!whole && isApart(whole) && isGone(whole);
			},
		);
	}

	/**
	 * While nobody can say what the vault is, this phone goes on with its own copy
	 * of a row the server has another one of, and asks later. A part of such a row
	 * that went with it waits too: an expense that was listed without its leg would
	 * come back and move no money.
	 */
	function holdParts(merged: Merged): void {
		const { changed, replaced } = merged;
		const now = nowIn(merged);
		for (const [id, mine] of replaced) {
			const has = changed.get(id);
			const place = placeOf(mine);
			if (!mine.row || !place || !has?.p?.deleted || has.bad) continue;
			const part = { table: place.table, mine: mine.row as Row };
			if (!isWithGoneWhole(part, now)) continue;
			const before = merged.own.get(id) ?? held.records.get(id);
			changed.set(id, {
				...{ v: before?.v ?? 0, p: mine, own: copyOf(core.p, before) },
				...{ s: has.s, seal: has.seal, theirs: has.p },
				...{ part: true, bad: "forked" },
			});
		}
	}

	/**
	 * The period ended without all this phone has: what the server's rows, in the
	 * clear by now, lack of it is set aside. `end` names the end, and `lacks` says
	 * whether it was without an upload this phone knows of. An earlier run, stopped
	 * halfway or for another end, may have found other rows there: what it listed
	 * goes once another choice lists all of it, and not when this phone holds
	 * something else since.
	 */
	async function keepBeside(
		rows: readonly WireRecord[],
		{ end, lacks }: { end: string; lacks: boolean },
	): Promise<LookedAt> {
		const theirs = new Map(
			rows.map(({ table, row }): [string, Held] => {
				const wire = toWireRow(table, row);
				const p = { table, row: wire } as Payload;
				// In the clear a row has neither a sealing nor times.
				const plain = { v: 0, s: 1, seal: NO_SEALING, own: null, p };
				return [nameOf(table, rowIdOf(table, wire)), plain];
			}),
		);
		const now = (name: string) => theirs.get(name) ?? null;
		const mine = rowsOwn(held, lacks);
		const lost = [...mine].flatMap(
			([name, { p }]) =>
				(p && lostOf(name, p, now(name)?.p ?? null, true)) ?? [],
		);
		const side = { held: mine, nameOf };
		await putAside(lost, now, theirs.keys(), { end, side });
		return { end } as LookedAt;
	}

	return {
		adopt,
		keepBeside,
		holdParts,
		/** For a restored vault that does not add up, so nothing else of it is settled. */
		async keepLostUnder(merged: Merged): Promise<void> {
			await putAside(lostUnder(merged), nowIn(merged), merged.changed.keys());
		},
		/** In a vault that only went on: `covered` is what a gap says of the copies this phone had (mend.ts). */
		async keepUnseen(
			merged: Merged,
			covered: ReadonlyMap<string, Payload>,
		): Promise<void> {
			const told = new Map([...waitedUnder(merged), ...covered]);
			const replaced = new Map([...merged.replaced, ...told]);
			const lost = lostUnder({ ...merged, replaced }, silentIn(merged, told));
			await putAside(lost, nowIn(merged), merged.changed.keys());
		},
	};
}
