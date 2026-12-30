// Records the server has in a version nobody can use: a damaged one, or one
// under a key that is gone. A phone with a good copy writes that again on top;
// when the person's phones have none, the person may give the record up, which
// writes a deletion that says so. Each such version carries a mark of the copy
// it was made from (mended.ts), and a phone with a newer one writes its own on
// top of it. So in whatever order the phones wake, the newest good copy ends up
// in the vault, somebody's own deletion among them, and a change somebody made
// since is never written over.
//
// Balances are not worked out again. An exact copy is right as it is. When an
// older one goes back that a balance hangs on, its account asks to be checked
// (`check` in the sealed record), and is listed on every phone until the person
// types the balance or says that it is right.
import { timesOf, wholesOf } from "./aside";
import { asGiven, unprovenIn } from "./checksum";
import type { Core } from "./core";
import { saidAt } from "./edits";
import {
	type Held,
	isForgottenBy,
	isUnread,
	type Merged,
	sameContent,
} from "./held";
import {
	gapAfter,
	gapIn,
	missedIn,
	originOf,
	standing,
	withGap,
} from "./mended";
import { placeIn } from "./namers";
import { aboutIn, isGivenUp, type Payload, sealHead } from "./records";
import { copyOf, NO_SEALING, nameOfCopy } from "./sealing";
import type { Discarding, FullRow, Issue, SetAsideRow } from "./types";

type Row = FullRow["row"];

/** `discard` of something the person cannot let go of. */
export class DiscardRefused extends Error {
	override readonly name = "DiscardRefused";
	constructor(readonly kind: Issue["kind"]) {
		super("This cannot be discarded");
	}
}

/** Rows whose loss leaves a balance unexplained, beside the account itself. */
const BALANCED: readonly unknown[] = ["AccountLeg", "AssetSnapshot"];

/**
 * What an upload writes over the version the server has. `name`: the sealing the
 * head vouches for (core.ts, `vouchedNames`); undefined when it vouches for none,
 * and always of a head. A copy that goes over somebody's older one misses what that
 * one missed, by the name it has there.
 */
export function mendedPayload(
	held: Pick<
		Held,
		"v" | "s" | "p" | "own" | "seal" | "theirs" | "counted" | "fix" | "told"
	>,
	name: string | undefined,
): Payload {
	const { v, s, theirs, counted, fix, told } = held;
	// The word on a loss makes a version of its own, though the row is as it was.
	const p =
		held.p && told
			? { ...held.p, times: saidAt(timesOf(held.p), told.at) }
			: held.p;
	const at = s + 1;
	if (fix === "rewrite" && p) return p;
	const missed = (counted !== undefined && missedIn(theirs)) || {
		upTo: counted ?? s,
		...(name && { over: name }),
	};
	const copy = { v, p, name: nameOfCopy(held) };
	if (p)
		return withGap(
			{ ...p, mended: { from: originOf(copy), at } },
			gapAfter(copy, missed),
		);
	return withGap(
		{ deleted: true, givenUp: true, mended: { from: 0, at } },
		missed.upTo > 0 ? gapAfter({ v: 0, p, name: "" }, missed) : undefined,
	);
}

const NOTHING_REPLACED: Pick<Merged, "replaced" | "own"> = {
	replaced: new Map(),
	own: new Map(),
};

/**
 * The mark of a head whose sums were made anew from what one phone held: nobody
 * vouches for the contents under it, so no receipt says that nothing was lost.
 * `over`: the sealing of the head it goes over, "" when that is gone or nobody
 * could open it, as nothing vouches for its name then; undefined where the sums go
 * on from the last head's. Every later head keeps the first one, and nobody can
 * take it off.
 */
export function markOf(
	last: Payload | null | undefined,
	over: string | undefined,
): { unproven?: string } {
	const mark = unprovenIn(last) ?? over;
	return mark === undefined ? {} : { unproven: mark };
}
/** The row of an account whose balance nobody can vouch for, or null. */
export function toCheck(held: Held | undefined): Row | null {
	const { check, row } = held?.p ?? {};
	return check === true && row ? (row as Row) : null;
}

/**
 * Whether the person can be asked about the balance now. Not while the copy of
 * the account still has to go back: that says itself how old it is, and a word
 * on the balance would send it as a plain change instead.
 */
export const isAsking = (held: Held | undefined): boolean =>
	held?.fix !== "put_back" && toCheck(held) !== null;

export function createMend(core: Core) {
	const { held, log, checksum, idOf, idOfHead } = core;

	/** The newest version of a record that nobody could use is one this phone's copy can go on top of. */
	const isAhead = ({ v, s }: Held) => s >= v;
	/** Of the head: the server said that there is none, and that is listed or was tapped (`listHeadGone`). */
	const isGone = (head: Held | undefined) =>
		head?.bad === "missing" && head.s === 0;

	/** What letting go of the issue of this record does. */
	function discardingOf(id: string, kind: Issue["kind"]): Discarding {
		const record = held.records.get(id);
		// The head is gone, and this phone can make another (`headAgain`).
		if (kind === "withheld" && isGone(record)) return "puts_back";
		if (kind === "older" || kind === "forked" || kind === "missing")
			return "takes_servers";
		if (!record || record.why === "newer_app" || kind === "withheld")
			return "refused";
		// It opened, and is not what this phone wrote there: a real older version.
		if (record.theirs) return "takes_servers";
		const isHead = id === idOfHead();
		// A phone that does not have all rows yet sends nothing.
		const state = core.vaultState();
		const isAllThere = state === "proven" || state === "all_there";
		const isOpen = isHead ? held.feed().complete : isAllThere;
		// A head goes back whatever its number is: an old one that is damaged has a
		// lower one, and nothing could be sent any more. The new one has the mark.
		if (!(isHead || isAhead(record)) || !isOpen) return "refused";
		if (record.p) return "puts_back";
		// The head has the period and the checksum: nobody can make up another.
		return isHead ? "refused" : "gives_up";
	}

	/** Whether the way out of the vault stands beside this issue: the server holds a record back, or its head is another one than this phone's and nothing proves the records under it. */
	const mayLeave = (id: string, kind: Issue["kind"]): boolean =>
		(kind === "withheld" || kind === "older" || kind === "forked") &&
		id === held.feed().vault &&
		(kind === "withheld" ||
			(core.host.keys() !== null && !core.isGivenWhole()));

	/**
	 * Of each copy that goes back, what it does to a balance: an account from an
	 * older copy, or one that was given up while its legs went on; a leg or a
	 * recorded balance from an older copy; a leg that goes after all, with an
	 * expense or a transfer somebody deleted without knowing it had one.
	 */
	function askBalances(changed: Merged["changed"]): void {
		const now = (id: string) =>
			(changed.has(id) ? changed.get(id) : held.records.get(id)) ?? undefined;
		const ask = (id: string) => {
			const account = now(id);
			if (!account?.p?.row) return;
			// Asked about already, it is written again all the same: the person's word
			// on it may be on its way from a phone that could not read this row.
			if (toCheck(account) && account.fix) return;
			const p = { ...account.p, check: true };
			if (account.fix === "put_back") changed.set(id, { ...account, p });
			else if (!account.bad)
				changed.set(id, {
					...account,
					p,
					theirs: account.theirs ?? account.p,
					fix: "rewrite",
				});
		};
		for (const id of new Set([...held.records.keys(), ...changed.keys()])) {
			const record = now(id);
			if (record?.fix !== "put_back" || !record.p) continue;
			const p = goesWithItsWhole(record.p, now);
			if (p !== record.p) changed.set(id, { ...record, p });
			// Something went on without it, also when the copy is the newest there was.
			const isOld =
				record.v < (record.counted ?? record.s) || isGivenUp(record.theirs);
			const accountId = p.accountId ?? (p.row as Row | undefined)?.accountId;
			if (p.table === "AssetAccount" && isOld) ask(id);
			else if (BALANCED.includes(p.table) && accountId && (isOld || p.check))
				ask(idOf("AssetAccount", String(accountId)));
		}
	}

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

	/** Marks a damaged record at the person's word: the next upload writes over it. */
	async function letGo(id: string, record: Held): Promise<void> {
		const fix = record.p ? "put_back" : "give_up";
		// A head of any number may be one from before a restore: then the version of
		// this phone's copy says nothing. One the records fit is of the very number.
		const isHead = id === idOfHead() && !!record.p;
		const { v, s } = record;
		const now: Held = {
			...record,
			...{ fix, asked: true },
			...(isHead && { v: core.headAsCounted() ? Math.min(v, s) : 0 }),
		};
		const changed: Merged["changed"] = new Map([[id, now]]);
		bringLegs(changed);
		askBalances(changed);
		await held.commit(changed, new Map([[id, null]]));
	}

	/**
	 * The person let go of these: each row is written again as it is, and says that
	 * its writer had seen them, so no other phone asks. No money moves by it. Where
	 * the server has no such row there is nothing to say it in, and each phone that
	 * had it asks. Nor over a record that was given up or whose gap is open: another
	 * phone still puts a newer copy there by itself, and a version on top of it would
	 * stop that. Nor over the very copy that was lost: the app died before it took
	 * the server's in, and the same loss would be found again.
	 */
	async function sayDecided(rows: readonly SetAsideRow[]): Promise<void> {
		const changed: Merged["changed"] = new Map();
		const at = new Date(core.host.now()).toISOString();
		for (const { table, rowId, seen = [] } of rows) {
			const id = idOf(table, rowId);
			const now = held.records.get(id);
			const isBack = now?.fix === "put_back";
			if (!now?.p || (now.bad && !isBack)) continue;
			// One that was given up has a gap as well, up to what nobody could read.
			if (gapIn(now.p)) continue;
			const told = now.told?.seen ?? [];
			const known = [...(copyOf(core.p, now)?.seen ?? []), ...told];
			const [lost] = seen;
			if (!lost || known.includes(lost)) continue;
			const word = { told: { at, seen: [...told, ...seen] } };
			// A copy that is on its way back says it with that, and waits as it did.
			const theirs = now.theirs ?? now.p;
			const isNew = { theirs, fix: "rewrite", asked: true } as const;
			changed.set(id, { ...now, ...word, ...(!isBack && isNew) });
		}
		if (changed.size > 0) await held.commit(changed);
	}

	/** Marks what this phone has a good copy of, in a vault that adds up. */
	function putBack(
		{ changed }: Merged,
		after: ReadonlyMap<string, Held>,
		given: NonNullable<Merged["given"]>,
	): void {
		const head = idOfHead();
		const names = checksum.vouched(asGiven(given, after.get(head)), after);
		for (const [id, record] of after) {
			if (id === head || !isUnread(record)) continue;
			const { counted: _was, ...rest } = record;
			const now: Held = { ...rest };
			// The head says by the name whether this phone's copy is the one that nobody
			// can read. The number the server gives says nothing: it may be damaged,
			// and one that is too low would make an older copy pass for that one.
			if (record.p && names) {
				const { v, s } = record;
				const isIt = names.get(id) === nameOfCopy(record);
				const newest = isIt ? v : Math.max(s, v + 1);
				if (newest !== s) now.counted = newest;
			}
			// Under a key this phone lacks another phone may read what is there, so
			// that waits for the person.
			if (record.bad === "altered" && record.p && isAhead(record))
				now.fix = "put_back";
			if (now.fix !== record.fix || now.counted !== record.counted)
				changed.set(id, now);
		}
	}

	/** Nothing goes back by itself in a vault that is not proven: it is listed, and waits for the person's word. */
	function waitForWord(
		{ changed }: Merged,
		after: ReadonlyMap<string, Held>,
	): void {
		const head = idOfHead();
		for (const [id, record] of after) {
			if (id === head || !isUnread(record)) continue;
			const { fix, ...rest } = record;
			if (fix && !record.asked) changed.set(id, rest);
		}
	}

	/**
	 * The server went back, and its versions were numbered again since: this
	 * phone's copies are not newer than anything. What the server gave is taken,
	 * and of a record nobody can read the copy goes on, as one of no known age.
	 * "It's right" on a balance is taken back when it was not sent yet: it was said of
	 * the entries of before, and some may be there again, or gone. Answers what this
	 * phone had of each that was taken.
	 */
	function forgetAges(
		{ changed }: Merged,
		after: ReadonlyMap<string, Held>,
	): Map<string, Payload> {
		const taken = new Map<string, Payload>();
		const head = idOfHead();
		for (const [id, record] of after) {
			const { s, p, bad, theirs, fix, seal, told } = record;
			if (id === head || !p) continue;
			const isNewer = !bad && fix === "put_back" && !!theirs;
			// A word on a loss of the account stays, as that is of the row alone.
			if (fix === "rewrite" && theirs?.check === true && !p.check)
				changed.set(
					id,
					told
						? { ...record, p: theirs }
						: { v: s, s, seal, own: null, p: theirs },
				);
			else if (isNewer && !isForgottenBy(theirs, p)) {
				changed.set(id, { v: s, s, seal, own: null, p: theirs });
				taken.set(id, p);
			} else if (isNewer || isUnread(record))
				changed.set(id, { ...record, v: 0 });
		}
		return taken;
	}

	/**
	 * Somebody changed a record that had been written again without this phone's
	 * newer copy. The change stays, and the gap closes with what this phone knew.
	 * What is lost by it the lists say (restore.ts, `lostUnder`). Not after a
	 * restore: the numbers were used again since.
	 */
	function closeGaps({ changed, replaced, own }: Merged): void {
		const head = idOfHead();
		for (const [id, mine] of replaced) {
			const before = own.get(id) ?? held.records.get(id);
			const now = changed.get(id);
			if (!before || !now?.p || now.bad || now.fix) continue;
			const isHead = id === head;
			const copy = { ...before, name: nameOfCopy(before) };
			if (!isHead && isMadeOf(before, now)) {
				// Its writer had this very copy, and what that one missed as well.
				const [own = ""] = copyOf(core.p, before)?.seen ?? [];
				const gap = now.seal.seen.includes(own) ? undefined : gapIn(mine);
				const p = withGap(now.p, gap);
				changed.set(id, { ...now, p, theirs: now.p, fix: "rewrite" });
				continue;
			}
			const how = standing(copy, now.v, now.p);
			if (how !== "covered" && !(isHead && how)) continue;
			// A lost head is only known to have said nothing more to a phone that
			// was in step with it.
			if (isHead && !checksum.fits(mine, held.records)) continue;
			const missed = missedIn(now.p) ?? { upTo: 0 };
			const closed = withGap(now.p, gapAfter(copy, missed));
			// The balance this phone had is lost under one made without it.
			const isAccount = now.p.table === "AssetAccount" && !!now.p.row;
			const p = isAccount ? { ...closed, check: true } : closed;
			changed.set(id, { ...now, p, theirs: now.p, fix: "rewrite" });
		}
	}

	/**
	 * Whether what is there was made from the very sealing that its gap names, so
	 * nothing is missing. Two damages one after the other bring such a gap back:
	 * whoever put the first copy back does not know what became of its own gap.
	 */
	function isMadeOf(before: Held, { p, seal }: Held): boolean {
		const over = gapIn(p)?.over;
		const [, pair] = before.once?.find(([name]) => name === over) ?? [];
		return pair !== undefined && seal.seen.includes(pair);
	}

	/**
	 * The copies that this phone's own go on top of. One of no known age may say
	 * what was lost in a restore and is not in this phone's. Whoever wrote it lists
	 * that too, but may never wake, and drops it when a receipt of this phone says
	 * that it may. Once each: they come again while this phone's is on its way.
	 */
	function* writtenOver(
		changed: Merged["changed"],
	): Generator<[string, Payload]> {
		for (const [id, now] of changed) {
			if (now?.fix !== "put_back" || !now.theirs) continue;
			const was = held.records.get(id)?.theirs;
			if (!was || !sameContent(was, now.theirs)) yield [id, now.theirs];
		}
	}

	/**
	 * The vault has records and no head, look after look: it is gone, or the feed
	 * only lags. A phone that knows the period makes it again in that period, and
	 * the server takes that only when there really is none. Until then nothing of
	 * these looks is taken in.
	 *
	 * By itself only from an exact copy, one that the records fit. Otherwise a server
	 * could take the head away, swap a row, and have this phone vouch for it. So the
	 * server is asked first whether there is one (still-there.ts), and then it waits
	 * for the person (`listHeadGone`). The new one says that nobody vouches for the
	 * contents (`markOf`), and its gap that records may have gone with the last one.
	 *
	 * This phone still remembers the versions it saw, so without its cache it lists
	 * the new head as older, for the person: an old vault served again looks the
	 * same. Null: it is not this phone's to make. `waits`: for the person.
	 */
	function headAgain(
		after: ReadonlyMap<string, Held>,
	): ReturnType<typeof sealHead> | "waits" | null {
		const id = idOfHead();
		const { period, highest = 0 } = log.vault() ?? {};
		const isEmpty = ![...after].some(([other, { s }]) => other !== id && s > 0);
		// A vault without a record is one that ended.
		if (!period || isEmpty) return null;
		const copy = after.get(id)?.p;
		const isExact = !!copy && checksum.fits(copy, after);
		if (!isExact && !core.head()?.asked) return "waits";
		const last = isExact ? { payload: copy, isServers: false } : null;
		const counted = isExact ? undefined : Math.max(1, highest);
		const made = mendedPayload(
			{
				...{ v: 0, s: 0, seal: NO_SEALING, own: null },
				p: { phones: {}, ...copy, period },
				counted,
			},
			undefined,
		);
		const { sums, isAnew } = checksum.after(last, after, []);
		const mark = markOf(copy, isAnew ? "" : undefined);
		const head = { ...made, ...sums, ...mark };
		return sealHead(core.p, core.keys(), 0, head);
	}

	/** The server says that there is no head: listed for the person. A phone without a copy of one still knows the period. */
	async function listHeadGone(): Promise<void> {
		const id = idOfHead();
		const { period } = log.vault() ?? {};
		const head = core.head();
		if (!period) return;
		const p = head?.p ?? { phones: {}, period };
		const own = copyOf(core.p, head, { isHead: true }) ?? NO_SEALING;
		const gone: Held = {
			// Without a copy the number is only the highest one seen, and none of this.
			...{ v: head?.p ? head.v : 0, s: 0, p },
			...{ seal: NO_SEALING, own, bad: "missing" },
		};
		// Each look goes over the whole vault from here on: one of a few records can't
		// tell whether a head came.
		await held.startOver(new Map([[id, gone]]), new Map([[id, "withheld"]]));
	}

	return {
		discardingOf,
		mayLeave,
		headAgain,
		isHeadGone: () => isGone(core.head()),
		listHeadGone,
		letGo,
		sayDecided,
		putBack,
		waitForWord,
		forgetAges,
		closeGaps,
		writtenOver,
		/** What else goes back with the rows that do, and what all of it does to the balances. */
		settleMoney(merged: Merged): void {
			const { changed } = merged;
			bringLegs(changed, merged);
			askBalances(changed);
		},
		/** The person says that the balance is right. */
		async confirm(id: string, record: Held): Promise<void> {
			const { check: _check, ...p } = record.p as Payload;
			const theirs = record.theirs ?? (record.p as Payload);
			await held.commit(
				new Map([[id, { ...record, p, theirs, fix: "rewrite", asked: true }]]),
			);
		},
	};
}
