// Which uploads somebody knew of: a counter per writer, in every head.
//
// A head's version does not say it. After a restore the numbers are used again,
// so a head 8 may have been written by a phone that never saw heads 2 to 6. A
// writer's counter only goes up, so whoever knows a higher one than somebody
// else knows an upload the other does not.
//
//   head     counts: {<writer>: [<its uploads>, <the head's version at its last>]}
//
// A number is given out once, stored or not (naming.ts, `nextCount`): after a
// try that failed the next one is higher, so a receipt that counts the first
// says nothing of the second.
//
// A phone writes under one name until it learns of a restore. Its count under
// the old name speaks of rows the server lost, so it is only passed on once
// nothing of them is left to decide (prepare.ts), and the phone goes on under a
// new name.
//
// What a phone knew it knows for good. A head has room for so many names only,
// and one that fell out of it is not known to whoever comes later: a phone that
// still knows it is asked before it lets go of anything.
import {
	type KnownUploads,
	type Primitives,
	toBase64Url,
} from "@retrospend/crypto";
import type { Vouched } from "./proven";
import type { Payload } from "./records";

/** Writers in a head, and so in a receipt, which has room for these. */
export const MOST_WRITERS = 32;
type InHead = Record<string, [count: number, at: number]>;

export const newWriter = (p: Pick<Primitives, "randomBytes">): string =>
	toBase64Url(p.randomBytes(8));

export function countsIn(head: Payload | null | undefined): InHead {
	const counts: InHead = {};
	for (const [writer, value] of Object.entries(head?.counts ?? {})) {
		const [count, at] = Array.isArray(value) ? value : [];
		if (Number.isSafeInteger(count) && Number.isSafeInteger(at))
			counts[writer] = [count as number, at as number];
	}
	return counts;
}
export const uploadsIn = (head: Payload | null | undefined): KnownUploads =>
	Object.fromEntries(
		Object.entries(countsIn(head)).map(([writer, [count]]) => [writer, count]),
	);

/** What a head counts of one writer. */
const ownIn = (head: Payload, writer = ""): KnownUploads => {
	const count = uploadsIn(head)[writer];
	return count === undefined ? {} : { [writer]: count };
};

/** The higher count of each writer. */
export function together(...all: (KnownUploads | undefined)[]): KnownUploads {
	const most: Record<string, number> = {};
	for (const known of all)
		for (const [writer, count] of Object.entries(known ?? {}))
			most[writer] = Math.max(most[writer] ?? 0, count);
	return most;
}

/**
 * What a phone knows once it took in the records under this head. Every upload it
 * counts, when they are all there. Of a vault that nothing proves, or that has the
 * mark, only this phone's own (`writer`): what it said of the others another phone
 * would take for knowing their rows. Nothing is stored in between, so the next pull
 * that is proven learns them all.
 */
export const learnedFrom = (
	head: Payload,
	proof: Vouched | null,
	writer: string | undefined,
): KnownUploads => (proof ? uploadsIn(head) : ownIn(head, writer));

/** Whether `mine` has no upload that `theirs` lacks. */
export const isKnownTo = (mine: KnownUploads, theirs: KnownUploads) =>
	Object.entries(mine).every(([writer, n]) => (theirs[writer] ?? 0) >= n);

/** Whether a head could tell others of an upload it does not count yet. */
export const isNews = (known: KnownUploads, head: Payload): boolean =>
	Object.keys(countsIn(head)).length < MOST_WRITERS &&
	!isKnownTo(known, uploadsIn(head));

/**
 * What a receipt says of what is known: it has room for as many as a head, and
 * those in the head go first, as every phone meets them. One that is left out
 * reads as not known, so whoever knows it is asked.
 */
export function inReceipt(
	known: KnownUploads,
	head: Payload | null | undefined,
): KnownUploads {
	const first = uploadsIn(head);
	const names = Object.keys(known).sort(
		(a, b) => Number(b in first) - Number(a in first) || (a < b ? -1 : 1),
	);
	return Object.fromEntries(
		names.slice(0, MOST_WRITERS).map((name) => [name, known[name] as number]),
	);
}

/**
 * The counts of the next head: what the last one had, what this phone may pass
 * on, and its own upload. For that the one that wrote longest ago makes room;
 * what is only passed on takes what room is left, and pushes nobody out.
 */
export function countsAfter(
	last: Payload | null | undefined,
	passedOn: KnownUploads,
	own: { writer: string; count: number; at: number },
): InHead {
	const counts = countsIn(last);
	const names = new Set([...Object.keys(counts), own.writer]);
	for (const [writer, count] of Object.entries(passedOn)) {
		const [known = 0, at = own.at] = counts[writer] ?? [];
		if (count <= known) continue;
		if (!names.has(writer) && names.size >= MOST_WRITERS) continue;
		names.add(writer);
		counts[writer] = [count, at];
	}
	counts[own.writer] = [own.count, own.at];
	const oldest = Object.keys(counts)
		.filter((writer) => writer !== own.writer)
		.sort((a, b) => {
			const apart = (counts[a]?.[1] ?? 0) - (counts[b]?.[1] ?? 0);
			return apart || (a < b ? -1 : 1);
		});
	const extra = Object.keys(counts).length - MOST_WRITERS;
	for (const writer of oldest.slice(0, Math.max(0, extra)))
		delete counts[writer];
	return counts;
}
