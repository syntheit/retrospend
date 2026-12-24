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
import { headId } from "./records";
import type { Keys } from "./types";

export function createChecksum(
	p: Primitives,
	records: ReadonlyMap<string, Held>,
	keys: () => Keys,
) {
	/** The last term of each record, so a pull only hashes what is new. */
	const terms = new Map<string, { version: number; term: Uint8Array }>();
	const term = (id: string, version: number) =>
		version === 0 ? EMPTY_SUM : recordTerm(p, keys().sumKey, id, version);

	/** Over the versions the server gave. */
	function own(): Uint8Array {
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

	/** The head's sum, or null when the server's head is not one this phone took in and trusts. */
	function told(): Uint8Array | null {
		const head = records.get(headId(p, keys()));
		if (!head?.p || head.v !== head.s || head.bad || head.aside === head.s)
			return null;
		// A head without a sum fits no vault.
		return typeof head.p.sum === "string"
			? (fromBase64Url(head.p.sum) ?? EMPTY_SUM)
			: EMPTY_SUM;
	}

	return {
		/** Whether what this phone holds is what the head says; true when there is no head to go by. */
		fits(): boolean {
			const sum = told();
			return !sum || toBase64Url(sum) === toBase64Url(own());
		},
		/** The sum for the head once these writes are stored. */
		after(writes: Iterable<{ id: string; baseVersion: number }>): string {
			// The head's own sum still counts a record the server holds back.
			let sum = told() ?? own();
			for (const { id, baseVersion } of writes) {
				sum = subtractSums(sum, term(id, baseVersion));
				sum = addSums(sum, term(id, baseVersion + 1));
			}
			return toBase64Url(sum);
		},
	};
}
