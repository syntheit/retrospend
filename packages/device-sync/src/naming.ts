// The name this phone counts its uploads under, and their numbers (counts.ts),
// and what it remembers of the heads it accepted, beyond the cache.

import type { Vault } from "./action-log";
import type { Core } from "./core";
import { newWriter, together, uploadsIn } from "./counts";
import { periodIn } from "./period";
import type { Payload } from "./records";

/** This phone's counter when it was asked to raise the head. */
export type Raise = { writer?: string; count: number };

export function createNaming(core: Core) {
	const { host, p, log, held, keys, idOfHead } = core;

	/** Remembers the accepted head, and what it knows, beyond the cache. */
	async function noteHead() {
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
			knows: together(vault.knows, uploadsIn(head)),
			...(period ? { period } : {}),
		});
	}

	/** Before a row of the vault is taken in: what was set aside for the end of the period says nothing of it. */
	async function forgetBeside(): Promise<void> {
		const { beside, ...vault } = log.vault() ?? {};
		if (beside !== undefined) await log.setVault(vault as Vault);
	}

	/** Outside of the backups first: a crash between the two costs one more name, and no number is ever used under the one before. */
	async function giveName(vault: Vault): Promise<Vault & { writer: string }> {
		const writer = newWriter(p);
		await host.name?.set(writer);
		const named = { ...vault, writer, tried: 0 };
		await log.setVault(named);
		return named;
	}

	/**
	 * The server went back: from here on this phone counts under a new name, so
	 * no upload of it says that the ones the server lost are in there too.
	 * Before anything of the restore is stored: a crash must not forget it.
	 */
	async function takeNewName(): Promise<void> {
		const vault = log.vault();
		if (vault?.writer) await giveName(vault);
	}

	/** The name for the next upload: a new one for a phone that has none, or whose stores are older than what is kept outside of its backups. */
	async function nameNow(): Promise<Vault & { writer: string }> {
		const vault = log.vault();
		if (!vault) throw new Error("No vault to count an upload in");
		const { writer } = vault;
		if (writer === undefined) return giveName(vault);
		const isSure = !host.name || (await host.name.get()) === writer;
		return isSure ? { ...vault, writer } : giveName(vault);
	}

	/**
	 * The number of this phone's next upload, stored before anything can leave
	 * with it. Each is given out once: one that was tried may be stored although
	 * the phone was told that it is not, in a vault it is never shown, and a
	 * receipt that counts it would speak for the next one too.
	 */
	async function nextCount(): Promise<{ writer: string; count: number }> {
		const vault = await nameNow();
		const { writer, tried = 0 } = vault;
		const known = together(vault.knows, held.feed().knows);
		const count = Math.max(known[writer] ?? 0, tried) + 1;
		await log.setVault({ ...vault, tried: count });
		return { writer, count };
	}

	const ownCount = (): Raise => {
		const { writer } = log.vault() ?? {};
		return { writer, count: held.feed().knows?.[writer ?? ""] ?? 0 };
	};

	return {
		noteHead,
		/**
		 * Whether a head counts fewer uploads of this phone than it knows it made:
		 * the server went back, though without its cache the phone was not told. Or
		 * its name fell out of a full head, and another one costs nothing.
		 */
		isForgotten(head: Payload | undefined): boolean {
			const { writer = "", knows } = log.vault() ?? {};
			const count = head ? (uploadsIn(head)[writer] ?? 0) : Infinity;
			return count < (knows?.[writer] ?? 0);
		},
		forgetBeside,
		takeNewName,
		nextCount,
		ownCount,
		/** Whether a head was confirmed that counts an upload of this phone made since. */
		isRaised(from: Raise): boolean {
			const now = ownCount();
			return now.count > (now.writer === from.writer ? from.count : 0);
		},
	};
}
