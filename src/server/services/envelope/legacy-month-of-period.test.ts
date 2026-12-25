import { budgetMonthOf, isoDateIn } from "@retrospend/domain/envelope/months";
import {
	budgetPeriod,
	budgetPeriodRange,
	getCurrentFiscalMonth,
} from "@retrospend/domain/fiscal-month";
import { describe, expect, it } from "vitest";
import { monthOfPeriod } from "./legacy-month";

describe("monthOfPeriod", () => {
	// The old server wrote midnight on the 1st in its own zone, so the instant
	// moves with that zone; the month must not.
	it.each([
		["UTC", "2026-10-01T00:00:00Z"],
		["Buenos Aires (UTC-3)", "2026-10-01T03:00:00Z"],
		["Baker Island (UTC-12)", "2026-10-01T12:00:00Z"],
		["Auckland (UTC+13, the day before)", "2026-09-30T11:00:00Z"],
		["Kiritimati (UTC+14, the day before)", "2026-09-30T10:00:00Z"],
	])("%s is October 2026", (_zone, instant) => {
		expect(monthOfPeriod(new Date(instant))).toBe(202610);
	});

	it("crosses the year", () => {
		expect(monthOfPeriod(new Date("2025-12-31T11:00:00Z"))).toBe(202601);
		expect(monthOfPeriod(new Date("2026-12-01T00:00:00Z"))).toBe(202612);
	});
});

/**
 * The old budget page (0.4, use-budget-controller.ts and budget.service.ts)
 * opened on getCurrentFiscalMonth and listed the rows inside budgetPeriodRange
 * of it. The rule here must pick the same rows at every hour, zone and start day.
 */
describe("the month whose limits move", () => {
	const zones = [
		"UTC",
		"America/Argentina/Buenos_Aires",
		"Pacific/Auckland",
		"Pacific/Pago_Pago",
	];
	const instants = [
		"2026-12-25T15:00:00Z",
		"2026-12-31T23:59:00Z",
		"2027-01-01T00:00:00Z",
		"2027-01-01T02:59:00Z",
		"2027-01-01T03:00:00Z",
		"2027-01-01T11:30:00Z",
		"2026-12-14T23:30:00Z",
		"2026-12-15T10:59:00Z",
	];
	const written = [10, 11, 12, 13, 14].map((m) =>
		budgetPeriod(new Date(Date.UTC(2026, m - 1, 15, 12))),
	);

	it.each(zones)("is the old page's, in %s", (zone) => {
		for (const at of instants)
			for (const startDay of [1, 15, 28]) {
				const now = new Date(at);
				const range = budgetPeriodRange(
					getCurrentFiscalMonth(now, startDay, zone),
					zone,
				);
				const page = written.filter((p) => p >= range.gte && p < range.lt);
				const current = budgetMonthOf(isoDateIn(now, zone), [
					{ fromMonth: 0, startDay },
				]);
				expect(page).toHaveLength(1);
				expect(
					written.filter((p) => monthOfPeriod(p) === current),
					`${at} ${startDay}`,
				).toEqual(page);
			}
	});
});
