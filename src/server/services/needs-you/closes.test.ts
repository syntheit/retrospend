// Catches: a month's summary that waits a day more or less than seven, or that
// goes at the time of day its month was closed instead of at midnight.
import { expect, it } from "vitest";
import type { LoadedBook } from "~/server/services/envelope/inputs";
import { closeFacts } from "./index";

/** The months still waiting at `now`, closed at these instants, in Buenos Aires (UTC-3). */
function waitingAt(now: string, closedAt: Record<number, string>) {
	const loaded = {
		row: { timeZone: "America/Argentina/Buenos_Aires" },
		periods: [],
		closes: Object.entries(closedAt).map(([month, at]) => ({
			month: Number(month),
			closedAt: new Date(at),
			acknowledgedAt: null,
			revision: 1,
			ackRevision: null,
			recalc: null,
		})),
	} as unknown as LoadedBook;
	return closeFacts(loaded, new Date(now)).waiting.map((c) => c.month);
}

it("a summary waits through the seventh day after its close, and is gone on the eighth", () => {
	const closed = {
		// The last instant of Oct 7 there, eight days before, and the first of Oct 8, seven days before.
		202608: "2026-10-08T02:59:59.999Z",
		202609: "2026-10-08T03:00:00.000Z",
	};
	// The first, a middle and the last instant of Oct 15.
	for (const now of [
		"2026-10-15T03:00:00.000Z",
		"2026-10-15T15:00:00.000Z",
		"2026-10-16T02:59:59.999Z",
	])
		expect(waitingAt(now, closed), now).toEqual([202609]);
	expect(waitingAt("2026-10-16T03:00:00.000Z", closed)).toEqual([]);
});
