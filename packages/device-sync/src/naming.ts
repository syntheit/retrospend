// The name this phone counts its uploads under (counts.ts), and what it
// remembers of the heads it accepted, beyond the cache.
import type { Core } from "./core";
import { learned, newWriter, uploadsIn } from "./counts";
import { periodIn } from "./period";
import type { Payload } from "./records";

/** This phone's counter when it was asked to raise the head. */
export type Raise = { writer?: string; count: number };

export function createNaming(core: Core) {
	const { log, held, keys, idOfHead } = core;

	/** Remembers the accepted head, and what it knows, beyond the cache. */
	async function noteHead(before: Payload | null | undefined, next: boolean) {
		const vault = log.vault();
		const { v = 0, p: head } = core.head() ?? {};
		if (!vault || !head || v === 0) return;
		const period = periodIn(head);
		await log.setVault({
			...vault,
			head: idOfHead(),
			mark: v,
			highest: Math.max(vault.highest, v),
			userId: keys().userId,
			knows: learned(vault.knows, before, head, { next }),
			...(period ? { period } : {}),
		});
	}

	/**
	 * The server went back: from here on this phone counts under a new name, so
	 * no upload of it says that the ones the server lost are in there too.
	 * Before anything of the restore is stored: a crash must not forget it.
	 */
	async function takeNewName() {
		const vault = log.vault();
		if (vault?.writer)
			await log.setVault({ ...vault, writer: newWriter(core.p) });
	}

	/** The versions of the head start over: this phone made it again. */
	async function forgetMark() {
		const vault = log.vault();
		if (vault) await log.setVault({ ...vault, mark: 0 });
	}

	const ownCount = (): Raise => {
		const { writer } = log.vault() ?? {};
		return { writer, count: held.feed().knows?.[writer ?? ""] ?? 0 };
	};

	return {
		noteHead,
		/**
		 * Whether a head counts fewer uploads of this phone than it knows it made:
		 * the server went back, though without its cache the phone was not told.
		 */
		isForgotten(head: Payload | undefined): boolean {
			const { writer = "", knows } = log.vault() ?? {};
			const count = head ? (uploadsIn(head)[writer] ?? 0) : Infinity;
			return count < (knows?.[writer] ?? 0);
		},
		takeNewName,
		forgetMark,
		ownCount,
		/** Whether a head was confirmed that counts an upload of this phone made since. */
		isRaised(from: Raise): boolean {
			const now = ownCount();
			return now.count > (now.writer === from.writer ? from.count : 0);
		},
	};
}
