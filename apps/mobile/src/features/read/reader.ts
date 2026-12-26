// Which read a call belongs to. Only a read that says how old its answer is may
// be given one the phone kept (protection/kept-answers.ts): an edit that starts
// from the server's row, or a payment, must fail instead.

export interface Reader {
	/** When the oldest answer in it was fetched, once one came from the phone. */
	since: string | null;
}

let now: Reader | null = null;

/** The read whose calls are being made at this moment. Asked before the first await of a call. */
export const currentReader = (): Reader | null => now;

/** Makes a call for `reader`: for one that a read makes after its first await. */
export function callFor<T>(reader: Reader | null, call: () => T): T {
	const before = now;
	now = reader;
	try {
		return call();
	} finally {
		now = before;
	}
}

/** Runs a read. `since`: null when every answer in it is of now. */
export async function readWith<T>(
	fetch: () => Promise<T>,
): Promise<{ data: T; since: string | null }> {
	const mine: Reader = { since: null };
	const data = await callFor(mine, fetch);
	return { data, since: mine.since };
}
