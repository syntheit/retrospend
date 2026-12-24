// The server's clock as its answers told it (the Date header). A protected
// phone books recurring items and closes months by itself, and a phone whose
// own clock runs ahead must not do that early, so that work asks here for the
// time and waits when there is none to trust.
const DAY_MS = 24 * 60 * 60 * 1000;

/** The server's time and the phone's at the moment an answer came. */
export interface ClockMark {
	server: number;
	phone: number;
}

/**
 * The time background work runs at, or null when the phone's clock is not to
 * be trusted: no server ever answered, the clock is more than a day past the
 * last answer (it may be wrong, or the phone was offline that long), or it is
 * behind where it was then, so somebody changed it since. A clock found a few
 * hours ahead is put right by as much; a server that names a later time than
 * the phone's changes nothing.
 */
export function trustedTime(
	mark: ClockMark | null,
	phoneNow: number,
): number | null {
	if (!mark || phoneNow < mark.phone || phoneNow - mark.server > DAY_MS)
		return null;
	return Math.min(phoneNow, phoneNow - mark.phone + mark.server);
}

const marks = new Map<string, ClockMark>();

export const serverClock = {
	/** `date`: the Date header of an answer that just came from `baseUrl`. */
	note(baseUrl: string, date: string | null, phone = Date.now()): void {
		const server = Date.parse(date ?? "");
		if (!Number.isNaN(server)) marks.set(baseUrl, { server, phone });
	},
	last: (baseUrl: string): ClockMark | null => marks.get(baseUrl) ?? null,
	/** What an earlier run kept, for when this one has not heard the server yet. */
	recall(baseUrl: string, kept: ClockMark | null): void {
		if (kept && !marks.has(baseUrl)) marks.set(baseUrl, kept);
	},
	forget: (baseUrl: string): void => void marks.delete(baseUrl),
};
