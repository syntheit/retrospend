import { wallTime } from "@retrospend/domain/time-zone";
import { expect, it } from "vitest";
import { FIXED_ZONES, namedZone } from "./named-zone";

/** Minutes from UTC at noon of that day. */
function offsetOf(zone: string, day: string): number {
	const at = Date.parse(`${day}T12:00:00.000Z`);
	const w = wallTime(new Date(at), zone);
	return (Date.UTC(w.year, w.month, w.day, w.hour, w.minute) - at) / 60_000;
}

it("each has its offset in every season, and a name the server's list has", () => {
	const listed = new Set(Intl.supportedValuesOf("timeZone"));
	for (const [offset, zone] of Object.entries(FIXED_ZONES)) {
		for (const day of ["2026-01-15", "2026-04-15", "2026-07-15", "2026-10-15"])
			expect([zone, offsetOf(zone, day)]).toEqual([zone, Number(offset)]);
		const { timeZone } = new Intl.DateTimeFormat("en-US", {
			timeZone: zone,
		}).resolvedOptions();
		expect([zone, zone === "UTC" || listed.has(timeZone)]).toEqual([
			zone,
			true,
		]);
	}
});

it.each([
	["GMT+03:00", "Asia/Riyadh"],
	["GMT-0300", "America/Cayenne"],
	["UTC-3", "America/Cayenne"],
	["+05:30", "Asia/Kolkata"],
	["GMT", "UTC"],
	["GMT+00:00", "UTC"],
	["Etc/UTC", "UTC"],
	["Etc/GMT", "UTC"],
	// These count from the other side: hours to reach UTC.
	["Etc/GMT-3", "Asia/Riyadh"],
	["Etc/GMT+3", "America/Cayenne"],
	// A place is what it says, and an offset no place has is left for the server to refuse.
	["America/Argentina/Buenos_Aires", "America/Argentina/Buenos_Aires"],
	["GMT+01:07", "GMT+01:07"],
])("%s is saved as %s", (zone, named) => {
	expect(namedZone(zone)).toBe(named);
});
