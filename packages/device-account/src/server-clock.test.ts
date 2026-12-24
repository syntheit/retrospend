import { describe, expect, it } from "vitest";
import { serverClock, trustedTime } from "./server-clock";

const T = Date.parse("2026-11-30T12:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

describe("the time background work may run at", () => {
	const heard = { server: T, phone: T };

	it("is the phone's while the server was heard within a day", () => {
		expect(trustedTime(heard, T + HOUR)).toBe(T + HOUR);
		expect(trustedTime(heard, T + DAY)).toBe(T + DAY);
	});

	it("is none before the server was ever heard, or past a day after it was", () => {
		expect(trustedTime(null, T)).toBeNull();
		expect(trustedTime(heard, T + DAY + 1)).toBeNull();
	});

	it("is none on a clock that is two days ahead, also while the server answers", () => {
		expect(trustedTime({ server: T, phone: T + 2 * DAY }, T + 2 * DAY)).toBe(
			null,
		);
	});

	it("puts a clock that is some hours ahead right by as much", () => {
		// 20 hours ahead: 08:00 on December 1 there is still noon on November 30.
		expect(
			trustedTime({ server: T, phone: T + 20 * HOUR }, T + 20 * HOUR),
		).toBe(T);
	});

	it("is none on a clock somebody set back since", () => {
		expect(trustedTime(heard, T - HOUR)).toBeNull();
	});

	it("never runs later than the phone's own clock because a server says so", () => {
		expect(trustedTime({ server: T + 40 * DAY, phone: T }, T + HOUR)).toBe(
			T + HOUR,
		);
	});
});

it("keeps the last answer, and an earlier run's only until this one hears its own", () => {
	const at = "https://a.test";
	serverClock.recall(at, { server: 1, phone: 1 });
	expect(serverClock.last(at)).toEqual({ server: 1, phone: 1 });
	serverClock.note(at, null, 5);
	expect(serverClock.last(at)).toEqual({ server: 1, phone: 1 });
	serverClock.note(at, "Mon, 30 Nov 2026 12:00:00 GMT", 7);
	serverClock.recall(at, { server: 1, phone: 1 });
	expect(serverClock.last(at)).toEqual({ server: T, phone: 7 });
	expect(serverClock.last("https://b.test")).toBeNull();
});
