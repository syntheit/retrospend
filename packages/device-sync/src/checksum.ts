// The checksum of the vault (crypto set-sum.ts) against what this phone was
// given. The head carries the sum over every other record and its version; a
// phone adds up its own. They differ when the server held a record back, gave
// an old copy of one, or when the pull is not up to the head yet.
import {
	addSums,
	EMPTY_SUM,
	fromBase64Url,
	type Primitives,
	recordTerm,
	subtractSums,
	toBase64Url,
} from "@retrospend/crypto";
import type { Held } from "./held";
import { headId, type Payload } from "./records";
import type { Keys } from "./types";

type Records = Iterable<readonly [id: string, held: Pick<Held, "s">]>;

export function createChecksum(p: Primitives, keys: () => Keys) {
	/** The last term of each record, so a pull only hashes what is new. */
	const terms = new Map<string, { version: number; term: Uint8Array }>();
	const term = (id: string, version: number) =>
		version === 0 ? EMPTY_SUM : recordTerm(p, keys().sumKey, id, version);

	/** Over the versions the server gave. */
	function own(records: Records): Uint8Array {
		const head = headId(p, keys());
		let sum = EMPTY_SUM;
		for (const [id, { s }] of records) {
			if (id === head) continue;
			let known = terms.get(id);
			if (known?.version !== s) {
				known = { version: s, term: term(id, s) };
				terms.set(id, known);
			}
			sum = addSums(sum, known.term);
		}
		return sum;
	}
	/** A head without a sum fits no vault. */
	const told = (head: Payload): Uint8Array =>
		typeof head.sum === "string"
			? (fromBase64Url(head.sum) ?? EMPTY_SUM)
			: EMPTY_SUM;

	return {
		/** Whether the records are the ones the head speaks of. */
		fits: (head: Payload, records: Records): boolean =>
			toBase64Url(told(head)) === toBase64Url(own(records)),
		/**
		 * The sum for the head once these writes are stored. `last`: the head they
		 * are made on. Its sum still counts a record the server holds back; without
		 * one, what is held counts.
		 */
		after(
			last: Payload | null,
			records: Records,
			writes: Iterable<{ id: string; baseVersion: number }>,
		): string {
			let sum = last ? told(last) : own(records);
			for (const { id, baseVersion } of writes) {
				sum = subtractSums(sum, term(id, baseVersion));
				sum = addSums(sum, term(id, baseVersion + 1));
			}
			return toBase64Url(sum);
		},
	};
}
