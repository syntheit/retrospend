// What the uploads in the journal came to, by the newest head the server gave.
import {
	type RecordModel,
	recordSpec,
	SEALED_COLUMNS,
} from "@retrospend/api-contract/protection-inventory";
import type { WireRow } from "@retrospend/api-contract/protection-rows";
import type { Batch, Entry } from "./action-log";
import type { Core } from "./core";
import {
	type Held,
	isUnread,
	type Merged,
	onServer,
	sameContent,
} from "./held";
import { mendedIn } from "./mended";
import type { Proven } from "./proven";
import { isGivenUp, type Payload, placeOf, rowIdOf } from "./records";

/** Whether a row's id was drawn by the action that made it, so nobody else can have made it. */
function isOnlyOurs(payload: Payload): boolean {
	const { table } = placeOf(payload) ?? {};
	return (
		!!table &&
		!Object.hasOwn(SEALED_COLUMNS, table) &&
		recordSpec(table).key.join() === "id"
	);
}

/** The records an upload is looked for in. */
type Get = (id: string) => Held | null | undefined;

/** What a version said, but for the question on a balance: a phone puts its own into a copy that waits to go back. */
const bare = ({ check: _check, ...payload }: Payload): Payload => payload;

export function createSettling(core: Core) {
	const { log, held, idOf, idOfHead } = core;

	/**
	 * A head written again from an older copy cannot name the uploads of the one
	 * that was lost. An upload is stored whole or not at all, and a version is
	 * written once: when a row of it is missing or older, or is of another sealing
	 * under the version it gave, it never was. The same words sealed twice are two
	 * uploads: an earlier try is not the one that is stored. Answers how many of its
	 * rows show that it was: they are of its sealing, also where nobody can read one
	 * any more; a later version went on from its content; or it made them, whatever
	 * became of them since. One that was given up says nothing, nor does one that
	 * lost its sealing with its content: where the others show the upload was stored,
	 * this phone's copy goes back over it (judge.ts), and where none does, all of it
	 * runs again. 0: nothing says so.
	 */
	function shownOf({ wrote }: Batch, head: Payload, get: Get): number {
		if (!mendedIn(head)) return 0;
		let shown = 0;
		for (const [id, { version, payload, seal }] of Object.entries(wrote)) {
			if (id === idOfHead()) continue;
			const now = get(id);
			if (!now || now.s < version) return 0;
			if (isGivenUp(now.p)) continue;
			if (now.s === version) {
				if (now.seal.name === seal.name) shown++;
				else if (!isUnread(now)) return 0;
				continue;
			}
			const there = now.v === version ? now.p : undefined;
			if (there && !sameContent(bare(there), bare(payload))) return 0;
			if (there || (version === 1 && now.p && isOnlyOurs(now.p))) shown++;
		}
		return shown;
	}

	/** Something it sent is not known to be stored yet. */
	const isOpen = ({ settles }: Batch) =>
		settles.some(({ key }) => {
			const entry = log.entries.get(key);
			return entry && !entry.sentAt;
		});

	/**
	 * The uploads that are stored although no head names them. Only one got in on
	 * a head, and the one that did has all the rows that show another one was,
	 * and what the other lacks. When nothing tells them apart any more it is the
	 * one that did less: what the other did beyond it runs again, and is stored or
	 * listed then. One with nothing left to settle comes last: after a restore an
	 * old try is on the same head, and its rows are there by a later upload.
	 */
	function unnamed(over: readonly Batch[], head: Payload, get: Get): Batch[] {
		const found = new Map<number, { batch: Batch; shown: number }>();
		const byWork = [...over].sort(
			(a, b) => a.settles.length - b.settles.length,
		);
		for (const some of [byWork.filter(isOpen), byWork]) {
			const settled = new Set(found.keys());
			for (const batch of some) {
				const shown = settled.has(batch.base) ? 0 : shownOf(batch, head, get);
				if (shown > (found.get(batch.base)?.shown ?? 0))
					found.set(batch.base, { batch, shown });
			}
		}
		return [...found.values()]
			.map(({ batch }) => batch)
			.sort((a, b) => a.base - b.base);
	}

	/**
	 * A write that was refused, though its rows are there: its first upload was
	 * lost in a restore, and another phone that had seen it has put it back. Only in a
	 * vault that is proven: until then it stays listed, and is looked for at each pull.
	 */
	async function dropDone(_proof: Proven): Promise<void> {
		const isThere = ({ table, key }: NonNullable<Entry["made"]>[number]) =>
			!!onServer(
				held.records.get(
					idOf(table, rowIdOf(table as RecordModel, key as WireRow)),
				),
			)?.row;
		for (const { id, kind, entry } of log.listed())
			if (kind === "refused" && entry?.made?.every(isThere))
				await log.dropIssue(id);
	}

	/** The upload can never be stored any more, as the head is past it and does not name it: only a head that is proven says that. The actions in it run again either way. */
	const forgetPast = (_proof: Proven, { id }: Batch) => log.forget(id);

	/**
	 * Settles the uploads the newest head names. Needs no key, and no proof: only
	 * this phone makes up their names, so the server has it. Which of its rows the
	 * server gives does not matter, as this phone holds them all as its own copies by
	 * then (judge.ts, `compareOwn`), and lists what another vault lacks of them.
	 */
	async function settleStored(): Promise<void> {
		for (;;) {
			const stored = core.storedBatch();
			if (!stored) return;
			// Nor did any other on the same head get in. They go first: with this one
			// out of the journal, one of them would seem to be the stored one.
			for (const { id, base } of [...log.batches.values()])
				if (base === stored.base && id !== stored.id) await log.forget(id);
			await core.settle(stored);
		}
	}

	/** The uploads in the journal that a head is past. */
	const under = ({ version }: { version: number }) =>
		[...log.batches.values()].filter(({ base }) => version > base);

	return {
		/**
		 * The uploads this pull shows to be stored: the one its head names, or else
		 * the ones its rows tell of. Not one with nothing left to settle: a later
		 * upload sent all of it, so what this phone holds may be newer (judge.ts
		 * writes what they say over a record nobody can read).
		 */
		storedIn({ changed, given }: Merged): Batch[] {
			if (!given) return [];
			const phones = given.payload.phones as Payload | undefined;
			const named = log.batches.get(String(phones?.[log.phone()]));
			if (named) return [named];
			const get: Get = (id) =>
				changed.has(id) ? changed.get(id) : held.records.get(id);
			return unnamed(under(given).filter(isOpen), given.payload, get);
		},
		settleStored,
		/** Settles every upload a head speaks about: stored, or never to be. The second only with a proof, and until then it stays in the journal. */
		async settleKnown(proof: Proven | null): Promise<void> {
			await settleStored();
			const given = held.feed().head;
			if (!given) return;
			const over = under(given);
			const stored = unnamed(over, given.payload, (id) => held.records.get(id));
			// The others first: once the stored one is gone, one of them would fit.
			if (proof)
				for (const batch of over)
					if (!stored.includes(batch)) await forgetPast(proof, batch);
			for (const batch of stored) await core.settle(batch);
			if (proof) await dropDone(proof);
		},
	};
}
