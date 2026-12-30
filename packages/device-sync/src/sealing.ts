// One sealing of a record, and what whoever sealed it had seen of the record
// before. Every version of a record names the ones its content was made from,
// each as `<version>:<print>` (crypto vault-record.ts), the newest first. So a
// phone that held one of them can look whether it was known to whoever wrote
// what is there now.
//
// A print costs about as much as reading the row once more, so the pair of a
// record's own version is worked out only when somebody asks: when the copy a
// phone holds stops being the version the server has. A pull, a look at the
// whole vault and a start print nothing.
import { MOST_SEEN, type Primitives, recordPrint } from "@retrospend/crypto";
import type { Held } from "./held";
import type { Payload } from "./records";

export interface Sealing {
	/** Its name (records.ts, `sealOf`); empty for one without a nonce, and where the server has no record. */
	name: string;
	/** The versions its writer had seen, as pairs, the newest first. Empty of one nobody could read, and of a head. */
	seen: readonly string[];
}

/** What the person decided on of a record, by what each lost copy had seen that the server's had not (types.ts, `SetAsideRow.seen`). */
export interface Decided {
	/** Kept or let go of with this write. */
	told?: readonly string[];
	/** Kept before, and taken out again with this write: what is there then is not made from it. */
	untold?: readonly string[];
}

/** Of a record the server does not have, and of rows that never were in a vault. */
export const NO_SEALING: Sealing = { name: "", seen: [] };

/** Prints of payloads that are held: nobody changes one in place, so each is printed once. */
const printed = new WeakMap<Payload, string>();
/** One version of a record, and a print of what it says. */
export function pairOf(
	p: Primitives,
	version: number,
	payload: Payload,
): string {
	const print = printed.get(payload) ?? recordPrint(p, payload);
	printed.set(payload, print);
	return `${version}:${print}`;
}

/**
 * The sealing this phone's copy is from, its own version among what was seen;
 * null without a copy. Made for good as soon as the copy is not the server's
 * version any more (`own`), and never lost then. A head has no such list.
 */
export function copyOf(
	p: Primitives,
	held: Held | undefined,
	{ isHead = false }: { isHead?: boolean } = {},
): Sealing | null {
	if (!held?.p) return null;
	const { own, seal, s, theirs } = held;
	if (own) return own;
	const { name, seen } = seal;
	return {
		name,
		seen: isHead ? [] : [pairOf(p, s, theirs ?? held.p), ...seen],
	};
}

/** The name of the sealing this phone's copy is from. */
export const nameOfCopy = ({ own, seal }: Pick<Held, "own" | "seal">): string =>
	(own ?? seal).name;

/**
 * Whether this phone's copy says exactly what the server has, also when nobody can
 * open that any more: it is of the same sealing and of that very version. The name
 * alone says nothing: a server can put an old nonce on a newer record.
 */
export const isOfServers = ({
	v,
	s,
	own,
	seal,
}: Pick<Held, "v" | "s" | "own" | "seal">) =>
	own === null || (v === s && own.name !== "" && own.name === seal.name);

const versionIn = (pair: string) => Number(pair.slice(0, pair.indexOf(":")));
const printIn = (pair: string) => pair.slice(pair.indexOf(":") + 1);

/** The version the server has and all that its writer had seen; empty where nobody can read it, or there is none. */
export function seenOnServer(
	p: Primitives,
	held: Held | null | undefined,
): readonly string[] {
	const { s = 0, seal, bad, theirs, p: mine } = held ?? {};
	const payload = theirs ?? (bad ? null : mine);
	return payload && seal && s > 0 ? [pairOf(p, s, payload), ...seal.seen] : [];
}

/**
 * Whether whoever wrote a version had seen what this phone had: the one answer to
 * what is lost. `theirs`: the version and what its writer had seen; `mine`: the
 * same of this phone's copy, which is what may be lost. The first that holds:
 *
 * 1. `true`: they name my content. Nothing is lost.
 * 2. `false`: a content from before mine is theirs under a later number than it
 *    has here. They went on from an older copy, and never saw mine.
 * 3. `false`: at the newest version that both name they have another content. We
 *    went apart before that.
 * 4. `null`: nobody can tell, and the times decide (aside.ts, `lostOf`).
 *
 * A list is cut at 32, so my content may be gone from it though it was seen. By 2
 * that would ask in vain: a repair can put an old content under a number just above
 * mine, which stays a little longer. So 2 holds only for a list that still goes
 * below my version, as mine would be in that one.
 */
export function hasSeen(
	theirs: readonly string[],
	mine: readonly string[],
): boolean | null {
	const [own, ...before] = mine;
	if (own === undefined) return null;
	const isNamed = (pair: string) =>
		theirs.some((other) => printIn(other) === printIn(pair));
	if (isNamed(own)) return true;
	const isWhole = theirs.some((pair) => versionIn(pair) < versionIn(own));
	const isOlder = before.some((pair) =>
		theirs.some(
			(other) =>
				printIn(other) === printIn(pair) && versionIn(other) > versionIn(pair),
		),
	);
	if (isWhole && isOlder) return false;
	const met = mine.find((pair) =>
		theirs.some((other) => versionIn(other) === versionIn(pair)),
	);
	return met === undefined || theirs.includes(met) ? null : false;
}

/**
 * Lists of versions as one, for the version `at` that is about to be written: the
 * one place that merges and cuts them. By version, the newest first: put one behind
 * the other, a list of what the person decided on would push out the vault's own.
 * No pair twice. Two of one version stay both, as that is what two histories look
 * like.
 *
 * A number at or above `at` is of another line, one that a restore took or that a
 * period ended with. Its numbers are the higher ones until the row has passed them,
 * so those get half of the places, or what the line of this vault leaves free.
 * A reader never relies on what was cut.
 */
export function mergedSeen(
	pairs: Iterable<string>,
	at: number,
): readonly string[] {
	const all = [...new Set(pairs)].sort((a, b) => versionIn(b) - versionIn(a));
	const other = all.filter((pair) => versionIn(pair) >= at);
	const line = all.filter((pair) => versionIn(pair) < at);
	const free = Math.max(MOST_SEEN / 2, MOST_SEEN - line.length);
	const kept = newestOf(other, free);
	return [...kept, ...newestOf(line, MOST_SEEN - kept.length)];
}
/** The same of the version the server has. Its own print is asked for only when its list does not say it already. */
export function knewOf(
	p: Primitives,
	now: Held | null | undefined,
	mine: readonly string[],
): boolean | null {
	const isIn = !now?.bad || !!now.theirs;
	if (now && isIn && hasSeen(now.seal.seen, mine)) return true;
	return hasSeen(seenOnServer(p, now), mine);
}

/** As many as fit of a list in order, and no version by half: one that names some of its contents would say that its writer did not know the others. */
function newestOf(pairs: readonly string[], most: number): readonly string[] {
	const next = pairs[most];
	if (next === undefined) return pairs;
	return pairs
		.slice(0, most)
		.filter((pair) => versionIn(pair) !== versionIn(next));
}

/**
 * What the next version of a record says that its writer had seen: the version its
 * content is made from, with that one's list. That is the server's for an ordinary
 * change, and this phone's own copy when a copy goes back. Nothing of a version it
 * only goes over: nobody took anything of that along. And what the person decided
 * on with this write (`Decided`).
 */
export function seenAfter(
	p: Primitives,
	now: Held | undefined,
	{ told = [], untold = [] }: Decided = {},
): readonly string[] {
	const seen = [
		...(copyOf(p, now)?.seen ?? []),
		...(now?.told?.seen ?? []),
		...told,
	];
	const isOut = new Set(untold);
	return mergedSeen(
		seen.filter((pair) => !isOut.has(pair)),
		(now?.s ?? 0) + 1,
	);
}
