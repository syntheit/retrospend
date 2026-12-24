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

/** Versions of one damaged record that are tried. */
const MOST_TRIED = 5000;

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

	const text = (sum: Uint8Array) => toBase64Url(sum);
	/** Whether the records are the ones the head speaks of. */
	const fits = (head: Payload, records: Records): boolean =>
		text(told(head)) === text(own(records));

	/**
	 * The versions the head counts for records nobody could open. Whatever
	 * damaged such a record may have changed its version too, which then proves
	 * nothing, and the vault only seems not to add up. Tried: that each was the
	 * copy this phone has, or the version before; or, for a single one, any that
	 * came before. Empty when the versions given are right, and null when these
	 * records do not explain what is missing.
	 */
	function counted(
		head: Payload,
		records: ReadonlyMap<string, Held>,
	): Map<string, number> | null {
		if (fits(head, records)) return new Map();
		const hurt = [...records].filter(
			([id, { bad, theirs }]) =>
				id !== headId(p, keys()) &&
				(bad === "altered" || bad === "unreadable") &&
				!theirs,
		);
		if (hurt.length === 0) return null;
		const wanted = text(told(head));
		let rest = own(records);
		for (const [id, { s }] of hurt) rest = subtractSums(rest, term(id, s));
		const addedUp = (versions: number[]) => {
			let sum = rest;
			for (const [i, [id]] of hurt.entries())
				sum = addSums(sum, term(id, versions[i] ?? 0));
			return text(sum) === wanted
				? new Map(hurt.map(([id], i) => [id, versions[i] ?? 0]))
				: null;
		};
		const asHeld = addedUp(hurt.map(([, h]) => (h.p ? h.v : h.s - 1)));
		if (asHeld || hurt.length > 1) return asHeld;
		const top = hurt[0]?.[1].s ?? 0;
		for (let v = 0; v < top && v < MOST_TRIED; v++) {
			const found = addedUp([v]);
			if (found) return found;
		}
		return null;
	}

	return {
		fits,
		counted,
		/**
		 * The sum for the head once these writes are stored. `last`: the head they
		 * are made on. Its sum still counts a record the server holds back, and a
		 * damaged one at the version it had; without a head, what is held counts.
		 */
		after(
			last: Payload | null,
			records: ReadonlyMap<string, Held>,
			writes: Iterable<{ id: string; baseVersion: number }>,
		): string {
			let sum = last ? told(last) : own(records);
			const was = last && counted(last, records);
			for (const { id, baseVersion } of writes) {
				sum = subtractSums(sum, term(id, was?.get(id) ?? baseVersion));
				sum = addSums(sum, term(id, baseVersion + 1));
			}
			return text(sum);
		},
	};
}
