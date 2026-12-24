// What a pull is worth before anything of it is stored: whether the feed is
// behind, whether the records are the ones the server's head speaks of, whether
// the server went back, and what there is to say of it.
import type { Core } from "./core";
import { type Held, isApart, type Merged } from "./held";
import { fromVault, VaultFailure } from "./network";
import type { Pulled } from "./pull";
import { openWire, type Payload } from "./records";
import type { RecordProblem } from "./types";

/**
 * `whole`: the records add up to the server's head; `wrong`: they do not.
 * `unknown`: its head could not be opened, or the person accepted the vault as
 * it is.
 */
export type Verdict = "whole" | "wrong" | "unknown";

export function createJudge(core: Core) {
	const { p, log, held, checksum, keys, idOfHead } = core;

	/**
	 * Every upload writes the head, so a pull that gives records without it is
	 * not up to date: the feed holds back what was written since the oldest open
	 * transaction. Nothing is missing or withheld yet.
	 */
	function isBehind({ ids, whole }: Pulled): boolean {
		const isStored =
			!whole && !held.feed().complete && held.records.has(idOfHead());
		return (whole || ids.size > 0) && !ids.has(idOfHead()) && !isStored;
	}

	const merge = ({ wires, ids, whole }: Pulled, isLast: boolean): Merged =>
		held.merge(
			wires,
			(wire) => openWire(p, keys(), wire),
			isLast && whole ? ids : null,
			{
				id: idOfHead(),
				mark: log.vault()?.mark ?? 0,
				wroteBy: (payload) => {
					const phones = payload.phones as Payload | undefined;
					return log.batches.get(String(phones?.[log.phone()]))?.wrote;
				},
				print: core.print,
			},
		);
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
		if (!head || given?.version !== head.s || head.aside === head.s)
			return "unknown";
		return checksum.fits(given.payload, after(merged)) ? "whole" : "wrong";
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

	const accused = () => {
		const kind = held.problems.get(idOfHead())?.kind;
		return kind === "withheld" || kind === "older";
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
	/**
	 * After a second look: a server restored since the first one can have the
	 * same head again, and proves nothing. It no longer knows the first one's end.
	 */
	async function checkFirstLook({ whole }: Pulled): Promise<void> {
		const cursor = whole && wrong?.cursor;
		if (!cursor) return;
		try {
			await fromVault(() => core.host.vault.changes({ cursor, limit: 1 }));
		} catch (error) {
			if (!(error instanceof VaultFailure && error.startOver)) throw error;
			wrong = null;
		}
	}

	/** What to say of each record this pull is about, null taking back what was said. */
	function findings(merged: Merged, verdict: Verdict) {
		const found = new Map<string, RecordProblem | null>();
		const head = idOfHead();
		for (const id of merged.changed.keys()) found.set(id, null);
		for (const [id, record] of after(merged)) {
			const { bad, aside, s } = record;
			if (!bad) continue;
			// Not said of a head nobody could open: it may explain them.
			if (isApart(record) && verdict === "unknown") found.delete(id);
			else found.set(id, aside === s ? null : bad);
		}
		if (verdict === "wrong") found.set(head, found.get(head) ?? "withheld");
		else if (!found.has(head)) found.set(head, null);
		return found;
	}

	return {
		isBehind,
		merge,
		judge,
		wentBack,
		accused,
		isProven,
		checkFirstLook,
		findings,
	};
}
