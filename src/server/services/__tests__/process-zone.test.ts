// Catches: a personal rule that reads the zone of the process it runs in, or
// UTC, where it means the person's. The server runs in UTC and a phone in its
// owner's zone, and both run this code. Every test here runs in a process
// whose zone (UTC+5:30, no DST) is neither UTC nor the person's.
import { addMonthsClamped, previousDueDay } from "@retrospend/domain/recurring";
import { dayKey } from "@retrospend/domain/time-zone";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "~prisma";
import { AmortizationService } from "../amortization.service";
import { ExpenseService } from "../expense.service";
import { findDuplicateExpense } from "../expense-duplicate";

vi.mock("~/server/db", () => ({ db: {} }));

const before = process.env.TZ;
beforeEach(() => {
	process.env.TZ = "Asia/Kolkata";
	expect(new Date("2026-08-01T00:00:00Z").getHours()).toBe(5);
});
afterEach(() => {
	process.env.TZ = before;
});

/** A client that answers nothing and keeps the `where` of each read. */
function asked() {
	const wheres: { date?: { gte?: Date; lt?: Date } }[] = [];
	const read = async (args: { where: (typeof wheres)[number] }) => {
		wheres.push(args.where);
		return null;
	};
	const db = {
		expense: { findFirst: read, findMany: read },
	} as unknown as PrismaClient;
	return { db, wheres };
}

describe("a spread expense has one part a month on the person's own days", () => {
	// Each start is the zone's midnight of the first day. By hand, from the
	// zone's offset on each day; stepping in UTC gives the day in the comment.
	const SPREADS = [
		// -4, and -5 once the clocks change on Nov 1 at 02:00 (UTC: Nov 30).
		[
			"America/New_York",
			["2026-10-01T04:00:00.000Z", "2026-10-01"],
			["2026-11-01T04:00:00.000Z", "2026-11-01"],
			["2026-12-01T05:00:00.000Z", "2026-12-01"],
			["2027-01-01T05:00:00.000Z", "2027-01-01"],
		],
		// +1, and +2 from Mar 29 (UTC: Mar 29 and Apr 29).
		[
			"Europe/Berlin",
			["2026-02-28T23:00:00.000Z", "2026-03-01"],
			["2026-03-31T22:00:00.000Z", "2026-04-01"],
			["2026-04-30T22:00:00.000Z", "2026-05-01"],
		],
		// +9 all year (UTC: Mar 29 and Apr 29).
		[
			"Asia/Tokyo",
			["2026-02-28T15:00:00.000Z", "2026-03-01"],
			["2026-03-31T15:00:00.000Z", "2026-04-01"],
			["2026-04-30T15:00:00.000Z", "2026-05-01"],
		],
		// The 31st takes a short month's last day (UTC: Mar 1 for the second).
		[
			"Asia/Tokyo",
			["2026-01-30T15:00:00.000Z", "2026-01-31"],
			["2026-02-27T15:00:00.000Z", "2026-02-28"],
			["2026-03-30T15:00:00.000Z", "2026-03-31"],
		],
		// -4, and -3 from Sep 6, a day that starts at 01:00: midnight is skipped.
		[
			"America/Santiago",
			["2026-08-06T04:00:00.000Z", "2026-08-06"],
			["2026-09-06T04:00:00.000Z", "2026-09-06"],
			["2026-10-06T03:00:00.000Z", "2026-10-06"],
		],
	] as const;

	for (const [zone, ...parts] of SPREADS)
		it(`${zone}, from ${parts[0][1]}`, () => {
			const got = new AmortizationService({} as PrismaClient).calculateSplits(
				new Date(parts[0][0]),
				"30",
				"30",
				parts.length,
				zone,
			);
			expect(
				got.map((p) => [p.date.toISOString(), dayKey(p.date, zone)]),
			).toEqual(parts);
		});
});

describe("in a process that is not in the person's zone", () => {
	it("steps months in the zone it is told", () => {
		const midnight = new Date("2026-10-15T04:00:00Z");
		expect(addMonthsClamped(midnight, 1, "UTC").toISOString()).toBe(
			"2026-11-15T04:00:00.000Z",
		);
		expect(
			addMonthsClamped(midnight, 1, "America/New_York").toISOString(),
		).toBe("2026-11-15T05:00:00.000Z");
	});

	// A due day is stored at UTC midnight and stepped in UTC. In New York that
	// instant is still the day before, so stepping there gives Mar 1.
	for (const zone of ["America/New_York", "Asia/Tokyo", "Asia/Kolkata"])
		it(`names the due day before in a process in ${zone}`, () => {
			process.env.TZ = zone;
			const previous = (day: string, frequency: "WEEKLY" | "MONTHLY") =>
				previousDueDay(
					{
						nextDueDate: new Date(`${day}T00:00:00Z`),
						anchorDay: Number(day.slice(8)),
						frequency,
					},
					"IN",
				);
			expect(previous("2026-03-31", "MONTHLY")).toBe("2026-02-28");
			expect(previous("2026-03-31", "WEEKLY")).toBe("2026-03-24");
			expect(previous("2026-03-01", "MONTHLY")).toBe("2026-02-01");
		});

	// Noon on Aug 1, as the form sends it, and the day it stands for. An
	// expense of that day is stored at its first instant, which in Tokyo is
	// still July 31 in UTC.
	const DAYS = [
		[
			"Asia/Tokyo",
			"2026-08-01T03:00:00Z",
			"2026-07-31T15:00:00.000Z",
			"2026-08-01T15:00:00.000Z",
		],
		[
			"America/New_York",
			"2026-08-01T16:00:00Z",
			"2026-08-01T04:00:00.000Z",
			"2026-08-02T04:00:00.000Z",
		],
	] as const;
	for (const [timeZone, noon, gte, lt] of DAYS) {
		const day = { gte: new Date(gte), lt: new Date(lt) };

		it(`looks for a duplicate over the day in ${timeZone}`, async () => {
			const { db, wheres } = asked();
			const date = new Date(noon);
			await findDuplicateExpense(db, "me", {
				title: "x",
				amount: "1",
				date,
				timeZone,
			});
			expect(wheres.map((w) => w.date)).toEqual([day]);
		});

		it(`lists a day's expenses over the day in ${timeZone}`, async () => {
			const { db, wheres } = asked();
			await new ExpenseService(db).getExpensesByDate(
				"me",
				new Date(noon),
				timeZone,
			);
			expect(wheres.map((w) => w.date)).toEqual([day]);
		});
	}
});
