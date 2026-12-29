// The checksums of the vault (crypto set-sum.ts) against what this phone was
// given. The head carries two sums over every other record: one over the names of
// the sealings, one over the versions. A phone adds up its own.
//
// The sealings say whether a vault is whole. They differ when the server held a
// record back, gave an old copy of one or another content once sealed for the
// same version, or when the pull is not up to the head yet. The versions are
// asked only then: whether every record is there, whatever is in it.
import {
	addSums,
	EMPTY_SUM,
	fromBase64Url,
	type Primitives,
	recordTerm,
	sealTerm,
	subtractSums,
	toBase64Url,
} from "@retrospend/crypto";
import { type Feed, type Held, isUnread } from "./held";
import { headId, type Payload } from "./records";
import { nameOfCopy } from "./sealing";
import type { Keys } from "./types";

type Given = Pick<Held, "s"> & { seal: { name: string } };
type Records = Iterable<readonly [id: string, held: Given]>;
/** A write by the name it is sealed under. */
export type Sealed = { id: string; seal: string };
/** What a head carries. */
export type Sums = { seals: string; sum: string };
/** A head to hold the records against. */
export interface Counting {
	payload: Payload;
	/** It is the very one the server has now, by its sealing. */
	isServers: boolean;
}

/** The newest head the server gave that this phone opened (`Feed.head`), to hold the records against. It may not be the one the server has now, which nobody can read then. */
export const asGiven = (
	{ version, payload, seal }: NonNullable<Feed["head"]>,
	now: Pick<Held, "s" | "seal"> | null | undefined,
): Counting => ({
	payload,
	isServers: seal === now?.seal.name && version === now.s,
});

/** The mark of a head whose sums were made anew from what one phone was given (mend.ts, `markOf`). */
export const unprovenIn = (head: Payload | null | undefined) =>
	typeof head?.unproven === "string" ? head.unproven : undefined;

export function createChecksum(p: Primitives, keys: () => Keys) {
	/** The last term of each record in either sum, so a pull only hashes what is new. */
	const known = {
		seals: new Map<string, { of: string; term: Uint8Array }>(),
		sum: new Map<string, { of: number; term: Uint8Array }>(),
	};
	function ofSeal(id: string, seal: string): Uint8Array {
		const last = known.seals.get(id);
		if (last?.of === seal) return last.term;
		const term = sealTerm(p, keys().sumKey, id, seal);
		known.seals.set(id, { of: seal, term });
		return term;
	}
	function ofVersion(id: string, version: number): Uint8Array {
		const last = known.sum.get(id);
		if (last?.of === version) return last.term;
		const term = recordTerm(p, keys().sumKey, id, version);
		known.sum.set(id, { of: version, term });
		return term;
	}

	/** Over what the server gave. A record it does not have counts nothing. */
	function added(
		records: Records,
		term: (id: string, held: Given) => Uint8Array,
	): Uint8Array {
		const head = headId(p, keys());
		let sum = EMPTY_SUM;
		for (const [id, held] of records)
			if (id !== head && held.s > 0) sum = addSums(sum, term(id, held));
		return sum;
	}
	const sealsOf = (records: Records) =>
		added(records, (id, { seal }) => ofSeal(id, seal.name));
	const versionsOf = (records: Records) =>
		added(records, (id, { s }) => ofVersion(id, s));

	/** Null for a head without it, which fits no vault, not even an empty one. */
	const told = (head: Payload, which: keyof Sums): Uint8Array | null =>
		typeof head[which] === "string" ? fromBase64Url(head[which]) : null;
	const isSame = (a: Uint8Array | null, b: Uint8Array) =>
		a !== null && toBase64Url(a) === toBase64Url(b);

	/** Whether the records are the very ones the head speaks of. */
	const fits = (head: Payload, records: Records): boolean =>
		isSame(told(head, "seals"), sealsOf(records));

	/**
	 * Whether the vault is whole by this head: the one place that says so. It is
	 * when the sums fit the records as given; or with each one nobody could open
	 * counted by the sealing of this phone's own copy, of the very version given;
	 * or, only by the very head the server has, by a copy of any version, as the
	 * number may be damaged with the nonce. By an older head that last one would
	 * take a newer version for the counted one, and a newer copy would be lost.
	 *
	 * Answers which sealing the head counts for each record nobody could open; null
	 * when nothing here proves the contents. Three sums, however many are damaged:
	 * no search for what might explain a difference, or a swap could be explained
	 * away beside enough damage.
	 */
	function proves(
		{ payload: head, isServers }: Counting,
		records: ReadonlyMap<string, Held>,
	): Map<string, string> | null {
		const id = headId(p, keys());
		const hurt = [...records].filter(([at, h]) => at !== id && isUnread(h));
		const wanted = told(head, "seals");
		const given = sealsOf(records);
		const asGiven = hurt.map(([at, h]) => [at, h.seal.name] as const);
		if (isSame(wanted, given)) return new Map(asGiven);
		for (const isAny of isServers ? [false, true] : [false]) {
			const own = hurt.map(([at, h]) => {
				const isCopy = !!h.p && h.s > 0 && (isAny || h.v === h.s);
				return [at, isCopy ? nameOfCopy(h) : h.seal.name] as const;
			});
			const less = asGiven.reduce(
				(sum, [at, name]) => subtractSums(sum, ofSeal(at, name)),
				given,
			);
			const sum = own.reduce(
				(all, [at, name]) => addSums(all, ofSeal(at, name)),
				less,
			);
			if (isSame(wanted, sum)) return new Map(own);
		}
		return null;
	}

	/**
	 * The sealing of each record that this head vouches for: it is in the sum, and
	 * the server did not only say so. Null when nothing proves the vault; when the
	 * head is not the very one the server has, as that may speak of an older vault;
	 * and under a head with the mark: whatever names the server gave were counted
	 * there. Which head is the newest no phone can know, so a name says who puts a
	 * copy back, and never whether something was lost (sealing.ts, `hasSeen`).
	 */
	function vouched(
		counting: Counting,
		records: ReadonlyMap<string, Held>,
	): ReadonlyMap<string, string> | null {
		const { payload, isServers } = counting;
		if (!isServers || unprovenIn(payload) !== undefined) return null;
		const hurt = proves(counting, records);
		return (
			hurt &&
			new Map([...records].map(([id, h]) => [id, hurt.get(id) ?? h.seal.name]))
		);
	}

	/** These sums once the writes are stored. `was`: the sealing that was counted for a record, where it is not the given one. */
	function moved(
		{ seals, sum }: Record<keyof Sums, Uint8Array>,
		records: ReadonlyMap<string, Given>,
		writes: readonly Sealed[],
		was?: ReadonlyMap<string, string>,
	): Sums {
		for (const { id, seal } of writes) {
			const { s = 0, seal: given } = records.get(id) ?? {};
			if (s > 0) {
				const old = was?.get(id) ?? given?.name ?? "";
				seals = subtractSums(seals, ofSeal(id, old));
				sum = subtractSums(sum, ofVersion(id, s));
			}
			seals = addSums(seals, ofSeal(id, seal));
			sum = addSums(sum, ofVersion(id, s + 1));
		}
		return { seals: toBase64Url(seals), sum: toBase64Url(sum) };
	}
	/** The sums over what is held, once these writes are stored. */
	const anew = (
		records: ReadonlyMap<string, Given>,
		writes: readonly Sealed[],
	): Sums =>
		moved(
			{ seals: sealsOf(records), sum: versionsOf(records) },
			records,
			writes,
		);

	return {
		fits,
		proves,
		vouched,
		anew,
		/** Whether every record is there at the version the head counts, whatever is in it. */
		isAll: (head: Payload, records: Records): boolean =>
			isSame(told(head, "sum"), versionsOf(records)),
		/**
		 * The sums for the head once these writes are stored. `last`: the head they
		 * are made on, null when nobody has an exact copy of it. A difference that
		 * nobody can explain stays in both sums, so a phone with the true rows still
		 * finds that they fit. `isAnew`: both were made from what is held instead,
		 * and then nobody vouches for the contents (mend.ts, the mark of a head).
		 * That is so without an exact copy of the head, and over a record whose
		 * counted sealing is not known.
		 */
		after(
			last: Counting | null,
			records: ReadonlyMap<string, Held>,
			writes: readonly Sealed[],
		): { sums: Sums; isAnew: boolean } {
			const isOverUnread = writes.some(({ id }) => isUnread(records.get(id)));
			const seals = last && told(last.payload, "seals");
			const sum = last && told(last.payload, "sum");
			const was = last && isOverUnread ? proves(last, records) : null;
			if (!seals || !sum || (isOverUnread && !was))
				return { sums: anew(records, writes), isAnew: true };
			// The number of a damaged record may be damaged too.
			const versions = isOverUnread ? versionsOf(records) : sum;
			const counted = { seals, sum: versions };
			return {
				sums: moved(counted, records, writes, was ?? undefined),
				isAnew: false,
			};
		},
	};
}
