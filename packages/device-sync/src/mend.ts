// Records the server has in a version nobody can use: a damaged one, or one
// under a key that is gone. A phone with a good copy writes that again on top;
// when the person's phones have none, the person may give the record up, which
// writes a deletion that says so. Each such version carries a mark of the copy
// it was made from (mended.ts), and a phone with a newer one writes its own on
// top of it. So in whatever order the phones wake, the newest good copy ends up
// in the vault, somebody's own deletion among them, and a change somebody made
// since is never written over.
import type { Core } from "./core";
import type { Held, Merged } from "./held";
import { mendMoney } from "./mend-money";
import { gapAfter, gapIn, originOf, standing, withGap } from "./mended";
import { isGivenUp, type Payload } from "./records";
import type { Discarding, Issue } from "./types";

/** `discard` of something the person cannot let go of. */
export class DiscardRefused extends Error {
	override readonly name = "DiscardRefused";
	constructor(readonly kind: Issue["kind"]) {
		super("This cannot be discarded");
	}
}

/** What an upload writes over the version the server has. */
export function mendedPayload(held: Held): Payload {
	const { v, s, p, counted, fix } = held;
	const newest = counted ?? s;
	const at = s + 1;
	if (fix === "rewrite" && p) return p;
	if (p)
		return withGap(
			{ ...p, mended: { from: originOf({ v, p }), at } },
			gapAfter(held, newest),
		);
	const gap: [number, number] | undefined =
		newest > 0 ? [0, newest] : undefined;
	return withGap(
		{ deleted: true, givenUp: true, mended: { from: 0, at } },
		gap,
	);
}

export function createMend(core: Core) {
	const { held, checksum, idOf, idOfHead } = core;

	/** The newest version of a record that nobody could use is one this phone's copy can go on top of. */
	const isAhead = ({ v, s }: Held) => s >= v;

	/** What letting go of the issue of this record does. */
	function discardingOf(id: string, kind: Issue["kind"]): Discarding {
		const record = held.records.get(id);
		if (kind === "older" || kind === "forked" || kind === "missing")
			return "takes_servers";
		if (!record || record.why === "newer_app" || kind === "withheld")
			return "refused";
		// It opened, and is not what this phone wrote there: a real older version.
		if (record.theirs) return "takes_servers";
		const isHead = id === idOfHead();
		// A phone that does not have all rows yet sends nothing.
		const isOpen = isHead ? held.feed().complete : core.isSound();
		if (!isAhead(record) || !isOpen) return "refused";
		if (record.p) return "puts_back";
		// The head has the period and the checksum: nobody can make up another.
		return isHead ? "refused" : "gives_up";
	}

	/** Marks a damaged record at the person's word: the next upload writes over it. */
	async function letGo(id: string, record: Held): Promise<void> {
		const fix = record.p ? "put_back" : "give_up";
		// A head of the same number may be one from before a restore. What it counts
		// tells: when that is not what is held, its version says nothing.
		const isOther =
			id === idOfHead() &&
			!!record.p &&
			!checksum.counted(record.p, held.records);
		const now: Held = { ...record, fix, ...(isOther && { v: 0 }) };
		const changed: Merged["changed"] = new Map([[id, now]]);
		mendMoney(held.records, changed, idOf);
		await held.commit(changed, new Map([[id, null]]));
	}

	/** Marks what this phone has a good copy of, in a vault that adds up. */
	function putBack(
		{ changed }: Merged,
		after: ReadonlyMap<string, Held>,
		head: Payload,
	): void {
		const counted = checksum.counted(head, after);
		for (const [id, record] of after) {
			if (id === idOfHead() || record.theirs) continue;
			if (record.bad !== "altered" && record.bad !== "unreadable") continue;
			const { counted: _was, ...rest } = record;
			const now: Held = { ...rest };
			const version = counted?.get(id) ?? record.counted;
			if (version !== undefined) now.counted = version;
			// Under a key this phone lacks another phone may read what is there, so
			// that waits for the person.
			if (record.bad === "altered" && record.p && isAhead(record))
				now.fix = "put_back";
			if (now.fix !== record.fix || now.counted !== record.counted)
				changed.set(id, now);
		}
	}

	/**
	 * The server went back, and its versions were numbered again since: this
	 * phone's copies are not newer than anything. What the server gave is taken,
	 * and of a record nobody can read the copy goes on, as one of no known age.
	 * Answers what this phone had of each that was taken.
	 */
	function forgetAges(
		{ changed }: Merged,
		after: ReadonlyMap<string, Held>,
	): Map<string, Payload> {
		const taken = new Map<string, Payload>();
		for (const [id, record] of after) {
			const { s, p, bad, theirs, fix } = record;
			if (id === idOfHead() || !p) continue;
			if (!bad && fix === "put_back" && theirs) {
				changed.set(id, { v: s, s, p: theirs });
				taken.set(id, p);
			} else if ((bad === "altered" || bad === "unreadable") && !theirs)
				changed.set(id, { ...record, v: 0 });
		}
		return taken;
	}

	/**
	 * Somebody changed a record that had been written again without this phone's
	 * newer copy. The change stays, and the gap closes with what this phone knew.
	 * Answers what it had of each. Not after a restore: the numbers were used
	 * again since, and restore.ts sets aside whatever was lost.
	 */
	function closeGaps({ changed, replaced }: Merged): Map<string, Payload> {
		const covered = new Map<string, Payload>();
		for (const [id, mine] of replaced) {
			const [before, now] = [held.records.get(id), changed.get(id)];
			if (!before || !now?.p || now.bad || now.fix) continue;
			// A copy of no known age gives way, and what it had more is not lost.
			const isAged = originOf(before) > 0 || isGivenUp(mine);
			if (!isAged) covered.set(id, mine);
			const isHead = id === idOfHead();
			const how = standing(before, now.v, now.p);
			if (how !== "covered" && !(isHead && how)) continue;
			// A lost head is only known to have said nothing more to a phone that
			// was in step with it.
			if (isHead && !checksum.fits(mine, held.records)) continue;
			if (!isHead) covered.set(id, mine);
			const upTo = gapIn(now.p)?.[1] ?? 0;
			const p = withGap(now.p, gapAfter(before, upTo));
			changed.set(id, { ...now, p, theirs: now.p, fix: "rewrite" });
		}
		return covered;
	}

	return {
		discardingOf,
		letGo,
		putBack,
		forgetAges,
		closeGaps,
		mendMoney: ({ changed }: Merged) => mendMoney(held.records, changed, idOf),
	};
}
