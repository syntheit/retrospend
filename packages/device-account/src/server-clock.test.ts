import { expect, it } from "vitest";
import { serverClock } from "./server-clock";

it("keeps the last answer that named a time, for each server", () => {
	const at = "https://a.test";
	expect(serverClock.last(at)).toBeNull();
	serverClock.note(at, "Mon, 30 Nov 2026 12:00:00 GMT", 7);
	serverClock.note(at, null, 9);
	expect(serverClock.last(at)).toEqual({
		server: Date.parse("2026-11-30T12:00:00.000Z"),
		phone: 7,
	});
	expect(serverClock.last("https://b.test")).toBeNull();
});
