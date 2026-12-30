// What a pull is worth before anything of it is stored: whether the feed is
// behind, whether the records are the ones the server's head speaks of, whether
// the server went back, and what there is to say of it.
import type { Batch } from "./action-log";
import { asGiven } from "./checksum";
import type { Core } from "./core";
import {
	type Held,
	isApart,
	isUnread,
	type Merged,
	onServer,
	sameContent,
	take,
} from "./held";
import { fromVault, VaultFailure } from "./network";
import { labelOf } from "./period";
import { provenBy, type Verdict } from "./proven";
import type { Pulled } from "./pull";
import { opener } from "./records";
import { copyOf, NO_SEALING, nameOfCopy } from "./sealing";
import type { RecordProblem } from "./types";

export function createJudge(core: Core) {
	const { p, log, held, checksum, keys, idOfHead } = core;

	/**
	 * Every upload writes the head, so a pull that gives records without it is
	 * not up to date: the feed holds back what was written since the oldest open
	 * transaction. Nothing is missing or withheld yet.
	 */
	function isBehind({ ids, whole }: Pulled): boolean {
		const isStored =
			!whole &&
			!held.feed().complete &&
			(held.records.get(idOfHead())?.s ?? 0) > 0;
		return (whole || ids.size > 0) && !ids.has(idOfHead()) && !isStored;
	}

	/** Of the period this phone is in; none before it knows one. */
	const labelNow = (): string | undefined => {
		const { period } = log.vault() ?? {};
		return period === undefined ? undefined : labelOf(p, period);
	};
	/** Of what this phone holds, read as each record is opened: before the pull changes any of it. */
	const nameOfOwn = (id: string): string | undefined => {
		const own = held.records.get(id);
		return own?.p ? nameOfCopy(own) || undefined : undefined;
	};
	const merge = ({ wires, ids, whole }: Pulled, isLast: boolean): Merged =>
		held.merge(
			p,
			wires,
			opener(p, keys(), { era: labelNow(), nameOfOwn }),
			isLast && whole ? ids : null,
			{
				id: idOfHead(),
				mark: log.vault()?.mark ?? 0,
			},
		);

	/**
	 * This upload of this phone is stored and not settled yet (settle.ts): a record
	 * under a version that upload wrote holds what it wrote. Any other content is
	 * not from this vault, and one that cannot be read is known all the same. Only
	 * once the pull is whole, as a head seen in an earlier one may be from before
	 * a restore. When a later version is there already, what this phone wrote is
	 * its copy, though it never pulled it: the record may have been damaged since,
	 * and given up or written again by somebody who had an older one. Nor is
	 * anything lost when the server names the upload and holds a row of it back: the
	 * upload is settled, and the row is this phone's copy as if it had pulled it.
	 */
	function compareOwn(
		{ changed, replaced, own }: Merged,
		{ wrote }: Batch,
	): void {
		const head = idOfHead();
		for (const [id, { version, payload, seal }] of Object.entries(wrote)) {
			const isHead = id === head;
			/** What this phone wrote, as if the feed had given it. */
			const mine: Held = {
				...{ v: version, s: version, p: payload },
				...{ seal, own: null },
			};
			/** Its copy, under a version nobody can read. */
			const asCopy = () => ({
				...{ v: version, p: payload },
				own: copyOf(p, mine, { isHead }),
			});
			// Of a first pull it may have come with an earlier page.
			const now = changed.get(id) ?? held.records.get(id);
			const { complete } = held.feed();
			const seen = (complete && held.records.get(id)?.v) || 0;
			if (now && now.s > version && seen < version && !isHead) {
				const later = onServer(now);
				if (!later) changed.set(id, { ...now, ...asCopy() });
				else {
					const { name, seen } = now.seal;
					const opened = { payload: later, seen: [...seen] };
					changed.set(id, take(p, mine, now.s, opened, { name, isHead }));
				}
				own.set(id, mine);
				replaced.set(id, payload);
			}
			if (!isHead && (now?.s ?? 0) < version && seen < version) {
				// Of a row it has not at all, what is held is this phone's.
				const theirs = now?.s ? onServer(now) : undefined;
				const bad = theirs ? "older" : "missing";
				const { s, seal } = now ?? { s: 0, seal: NO_SEALING };
				const there: Pick<Held, "s" | "seal" | "bad" | "theirs"> = isUnread(now)
					? (now as Held)
					: { s, seal, bad, ...(theirs && { theirs }) };
				changed.set(id, { ...there, ...asCopy() });
				continue;
			}
			if (now?.s !== version) continue;
			if (isUnread(now)) changed.set(id, { ...now, ...asCopy() });
			// Not `p`: that may be what this phone writes next, its question on the
			// account in it.
			const given = onServer(now);
			if (!given || now.bad || sameContent(given, payload)) continue;
			const before = held.feed().complete ? held.records.get(id) : undefined;
			changed.set(id, {
				...{ v: before?.v ?? 0, p: before?.p ?? null },
				own: copyOf(p, before, { isHead }),
				...{ s: now.s, seal: now.seal, bad: "altered", theirs: given },
			});
			replaced.delete(id);
		}
	}
	/** The held records as they will be. */
	function* after({ changed }: Merged): Generator<[string, Held]> {
		for (const [id, record] of held.records)
			if (!changed.has(id)) yield [id, record];
		for (const [id, record] of changed) if (record) yield [id, record];
	}

	/** Whether the records are the ones the server's head speaks of. */
	function judge(merged: Merged): Verdict {
		const id = idOfHead();
		const head = merged.changed.get(id) ?? held.records.get(id);
		const { given } = merged;
		if (!head || given?.version !== head.s) return "unknown";
		// After a restore the numbers are used again: the head this phone opened may
		// be another one than the damaged one the server has under its number. By
		// that one nobody is accused.
		const counting = asGiven(given, head);
		return (
			provenBy(checksum, counting, new Map(after(merged))) ??
			(counting.isServers ? "wrong" : "unknown")
		);
	}

	/**
	 * Whether the vault that adds up is another one than this phone has: older,
	 * or gone on from an older one. Another content of a record under the very
	 * head this phone holds is not that: no phone wrote both.
	 */
	function wentBack(merged: Merged): boolean {
		const before = held.records.get(idOfHead());
		const head = merged.changed.get(idOfHead()) ?? before;
		const isMoved = head?.p !== before?.p;
		for (const [id, record] of after(merged))
			if (
				isApart(record) &&
				(isMoved || id === idOfHead() || record.bad !== "forked")
			)
				return true;
		return false;
	}

	/** Said already. An older head on a cleared phone accuses nobody: it only remembers a newer one. */
	const accused = () => {
		const kind = held.problems.get(idOfHead())?.kind;
		const hasHead = !!held.records.get(idOfHead())?.p;
		return kind === "withheld" || (kind === "older" && hasHead);
	};
	/** The last whole pull that did not add up: the head it had, and where it ended. */
	let wrong: { head: string; cursor: string } | null = null;
	/**
	 * Whether two looks at the whole vault, however far apart, found the same
	 * head and records that do not add up to it. An upload between two pages
	 * does that once; the next look then has its head, or none while the feed is
	 * behind.
	 */
	function isProven({ whole, cursor }: Pulled, { given }: Merged): boolean {
		if (!whole || !given) return false;
		const head = `${given.version}:${core.print(given.payload)}`;
		const isSame = wrong?.head === head;
		wrong = { head, cursor };
		return isSame;
	}
	/** Whether the server still knows this cursor: it was not restored since it gave it. */
	async function isKnown(cursor: string): Promise<boolean> {
		try {
			await fromVault(() => core.host.vault.changes({ cursor, limit: 1 }));
			return true;
		} catch (error) {
			if (!(error instanceof VaultFailure && error.startOver)) throw error;
			return false;
		}
	}
	/**
	 * After a look at the whole vault, which asks with no cursor and so is not
	 * told of a restore. `before`: where the last pull that was taken in ended.
	 * And a server restored since a first look can have the same head again,
	 * which proves nothing.
	 */
	async function noticeRestore(
		pages: Pulled,
		before: string | undefined,
	): Promise<void> {
		if (!pages.whole) return;
		if (before && !pages.restored) {
			if (await isKnown(before)) return;
			pages.restored = true;
		}
		if (wrong && !(await isKnown(wrong.cursor))) wrong = null;
	}

	/** Bad versions met before, by record. */
	const met = new Map<string, number>();
	/**
	 * Whether the pull has a version nobody can open that was not met before.
	 * What was damaged on the way is whole at the next look, and nothing may be
	 * written over it.
	 */
	function isFirstSight(merged: Merged): boolean {
		let isNew = false;
		// Of a first pull the earlier pages are stored already.
		const { complete } = held.feed();
		for (const [id, record] of complete ? merged.changed : after(merged)) {
			if (!record?.bad || record.theirs || isApart(record)) continue;
			const was = complete ? held.records.get(id) : undefined;
			if (met.get(id) === record.s || (was?.bad && was.s === record.s))
				continue;
			met.set(id, record.s);
			isNew = true;
		}
		return isNew;
	}

	/** What to say of each record this pull is about, null taking back what was said. */
	function findings(merged: Merged, verdict: Verdict) {
		const found = new Map<string, RecordProblem | null>();
		const head = idOfHead();
		for (const id of merged.changed.keys()) found.set(id, null);
		for (const [id, record] of after(merged)) {
			const { bad, fix } = record;
			if (!bad) continue;
			// Not said of a head nobody could open: it may explain them.
			if (isApart(record) && verdict === "unknown") found.delete(id);
			else found.set(id, fix ? null : bad);
		}
		if (verdict === "wrong") found.set(head, found.get(head) ?? "withheld");
		else if (!found.has(head)) found.set(head, null);
		return found;
	}

	return {
		isBehind,
		merge,
		compareOwn,
		judge,
		wentBack,
		accused,
		isProven,
		noticeRestore,
		isFirstSight,
		after,
		findings,
	};
}
