// What the uploads in the journal came to, by the newest head the server gave.
import type { Batch } from "./action-log";
import type { Core } from "./core";
import { mendedIn } from "./mended";
import type { Payload } from "./records";

export function createSettling(core: Core) {
	const { log, held, idOfHead } = core;

	/**
	 * A head written again from an older copy cannot name the uploads of the one
	 * that was lost. One of them is stored when a row holds what it wrote and
	 * none is missing or older: an upload is stored whole or not at all, and one
	 * that was never stored may have had a row in common with one that was.
	 */
	function isUnderLostHead({ base, wrote }: Batch, head: Payload): boolean {
		const mended = mendedIn(head);
		if (!mended || base + 1 <= mended.from || base + 1 >= mended.at)
			return false;
		const rowsOfIt = Object.entries(wrote).filter(([id]) => id !== idOfHead());
		const now = (id: string) => held.records.get(id);
		return (
			rowsOfIt.every(([id, { version }]) => (now(id)?.s ?? 0) >= version) &&
			rowsOfIt.some(([id, { version, print }]) => {
				const { v, p } = now(id) ?? {};
				return v === version && !!p && core.print(p) === print;
			})
		);
	}

	/**
	 * The uploads that are stored although no head names them. Of several on one
	 * head only one got in. Another can fit the rows too, when what it had more
	 * came to nothing: the stored one wrote the most.
	 */
	function unnamed(over: readonly Batch[], head: Payload): Batch[] {
		const size = ({ wrote }: Batch) => Object.keys(wrote).length;
		const found = new Map<number, Batch>();
		for (const batch of over) {
			if (!isUnderLostHead(batch, head)) continue;
			const other = found.get(batch.base);
			if (!other || size(batch) > size(other)) found.set(batch.base, batch);
		}
		return [...found.values()].sort((a, b) => a.base - b.base);
	}

	return {
		/** Settles every upload a head speaks about: stored, or never to be. */
		async settleKnown(): Promise<void> {
			for (;;) {
				const stored = core.storedBatch();
				if (!stored) break;
				await core.settle(stored);
			}
			const given = held.feed().head;
			if (!given) return;
			const over = [...log.batches.values()].filter(
				({ base }) => given.version > base,
			);
			const stored = unnamed(over, given.payload);
			// The others first: once the stored one is gone, one of them would fit.
			for (const batch of over)
				if (!stored.includes(batch)) await log.forget(batch.id);
			for (const batch of stored) await core.settle(batch);
		},
	};
}
