// The server's clock as its answers told it (the Date header). A protected
// phone books recurring items and closes months by itself, and its own clock
// may be wrong or moved, so that work takes its time from here (drive.ts).

/** The server's time and the phone's at the moment an answer came. */
export interface ClockMark {
	server: number;
	phone: number;
}

const marks = new Map<string, ClockMark>();

export const serverClock = {
	/** `date`: the Date header of an answer that just came from `baseUrl`. */
	note(baseUrl: string, date: string | null, phone = Date.now()): void {
		const server = Date.parse(date ?? "");
		if (!Number.isNaN(server)) marks.set(baseUrl, { server, phone });
	},
	last: (baseUrl: string): ClockMark | null => marks.get(baseUrl) ?? null,
};
