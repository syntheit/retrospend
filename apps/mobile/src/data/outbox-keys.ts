// How the rows of one account's queue are named in its durable store: the one
// place that says so, for the outbox and for taking an older build's queue in
// (store-move.ts).

const WIDTH = 10;
const DISCARDED = "discarded:";

export type QueueList = "outbox" | "acked";

/** A row of one of the two lists. */
export interface QueuePlace {
	list: QueueList;
	/** It is no entry but the mark that keeps one off the list. */
	discarded: boolean;
	/** Its place in line. */
	seq: number;
	clientId: string;
}

/** The mark that keeps an entry that cannot be deleted off its list. */
export const discardedKey = (key: string): string => DISCARDED + key;

export function queueKeys(scope: string) {
	const lists: Record<QueueList, string> = {
		outbox: `outbox:${scope}:`,
		acked: `acked:${scope}:`,
	};
	return {
		/** The prefix of each list. */
		lists,
		/** The prefix of the undo generations; the client id follows. */
		undo: `undoGen:${scope}:`,
		/** The last place that was given out. */
		count: `outboxSeq:${scope}`,
		at: (list: QueueList, seq: number, clientId: string): string =>
			`${lists[list]}${String(seq).padStart(WIDTH, "0")}:${clientId}`,
		/** Null for a key of neither list. */
		read(key: string): QueuePlace | null {
			const discarded = key.startsWith(DISCARDED);
			const bare = discarded ? key.slice(DISCARDED.length) : key;
			const list = (["outbox", "acked"] as const).find((name) =>
				bare.startsWith(lists[name]),
			);
			if (!list) return null;
			const place = bare.slice(lists[list].length);
			return {
				list,
				discarded,
				seq: Number(place.slice(0, WIDTH)),
				clientId: place.slice(WIDTH + 1),
			};
		},
	};
}
