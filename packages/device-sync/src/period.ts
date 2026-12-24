// The protection period: from one turning on to the next turning off. Its
// secret is made with the vault and carried by every head, so a vault of
// another period is never taken for a newer state of this one: neither the one
// that was made when protection was turned on again, nor an old one served once
// more. Only a receipt under the secret (crypto receipt.ts), at a head no older
// than this phone knows, says that the period ended on purpose.
import {
	fromBase64Url,
	PERIOD_BYTES,
	type Primitives,
	receiptTag,
	toBase64Url,
} from "@retrospend/crypto";
import type { Vault } from "./action-log";
import type { Core } from "./core";
import type { Payload } from "./records";
import type { Receipt } from "./types";

export const newPeriod = (p: Pick<Primitives, "randomBytes">): string =>
	toBase64Url(p.randomBytes(PERIOD_BYTES));

export const periodIn = (head: Payload | null | undefined) =>
	typeof head?.period === "string" ? head.period : undefined;

/** Whether a head is of another period than the vault this phone is in. */
export const isOtherPeriod = (
	vault: Vault | null,
	head: Payload | null | undefined,
): boolean => {
	const theirs = periodIn(head);
	if (vault?.period !== undefined) return theirs !== vault.period;
	return theirs !== undefined && (vault?.left ?? []).includes(theirs);
};

export function createPeriod(core: Core) {
	const { p, log, held, rows, keys, idOfHead } = core;

	function known(): { secret: string; head: number } | null {
		const vault = log.vault();
		return vault?.period && vault.highest > 0
			? { secret: vault.period, head: vault.highest }
			: null;
	}
	const tagAt = (secret: string, head: number) =>
		receiptTag(p, fromBase64Url(secret) as Uint8Array, keys().userId, head);

	function fits(receipts: readonly Receipt[]): boolean {
		const own = known();
		return (
			own !== null &&
			receipts.some(({ head, tag }) => {
				try {
					return head >= own.head && tag === tagAt(own.secret, head);
				} catch {
					// Not a version: whoever wrote it.
					return false;
				}
			})
		);
	}

	return {
		known,
		fits,
		receiptFor(given?: number): Receipt | null {
			const own = known();
			const head = given ?? own?.head;
			return own && head ? { head, tag: tagAt(own.secret, head) } : null;
		},
		/** Leaves the period for whatever vault the server has. The actions stay pending. */
		async leave(): Promise<void> {
			const { period, left = [] } = log.vault() ?? {};
			const id = idOfHead();
			await held.bind(id);
			rows.forget();
			for (const batch of [...log.batches.values()]) await log.forget(batch.id);
			await log.setVault({
				head: id,
				mark: 0,
				highest: 0,
				left: period ? [...left, period] : left,
			});
		},
	};
}
