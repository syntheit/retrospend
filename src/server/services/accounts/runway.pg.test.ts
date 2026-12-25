/**
 * The average month of the runway on real rows: home ARS in Buenos Aires
 * (UTC-3), every row at its day's local midnight, as the app stores one.
 * Expected values are worked out by hand; `was` is what the version that
 * counted from the present instant said at noon, to show who the change moved:
 * accounts of one to six months, by less than one day's share.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTestUser, fixtureDb } from "~/test/pg-harness";
import { runwayStats } from "./runway";

const ZONE = "America/Argentina/Buenos_Aires";
/** Midnight in Buenos Aires, noon there, and the last instant of the day. */
const midnight = (day: string) => new Date(`${day}T03:00:00.000Z`);
const noon = (day: string) => new Date(`${day}T15:00:00.000Z`);
const lastInstant = (day: string) =>
	new Date(midnight(day).getTime() + 86_400_000 - 1);

const before = process.env.TZ;
beforeEach(() => {
	// Neither the user's zone nor UTC: the process's own must not matter.
	process.env.TZ = "America/New_York";
	vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
	process.env.TZ = before;
	vi.useRealTimers();
});

type Row = readonly [day: string, ars: number];

/** What the average month reads for these rows, at whatever instant is asked. */
async function averageOf(rows: readonly Row[]) {
	const { user, db } = await createTestUser();
	await fixtureDb.expense.createMany({
		data: rows.map(([day, amount]) => ({
			userId: user.id,
			title: "Row",
			amount,
			currency: "ARS",
			date: midnight(day),
			status: "FINALIZED" as const,
			pricingSource: "MANUAL" as const,
			exchangeRate: 1500,
			amountInUSD: amount / 1500,
		})),
	});
	return async (now: Date) => {
		vi.setSystemTime(now);
		const stats = await runwayStats(db, user.id, "ARS", ZONE);
		return stats.averageMonthlySpend;
	};
}

const monthly = (day: string, from: number, to: number, ars: number): Row[] =>
	Array.from({ length: to - from + 1 }, (_, i) => [
		`2026-${String(from + i).padStart(2, "0")}-${day}`,
		ars,
	]);

describe("a full account's average month", () => {
	const rentOnThe1st = monthly("01", 1, 11, 600_000);

	it.each([
		["2026-09-30", 600_000],
		// The rent of six months ago to the day is out: six of them, not seven.
		["2026-10-01", 600_000],
		["2026-10-02", 600_000],
		["2026-11-01", 600_000],
	])(
		"rent of 600,000 on the 1st since January, on %s",
		async (day, expected) => {
			const average = await averageOf(rentOnThe1st);
			for (const now of [midnight(day), noon(day), lastInstant(day)])
				expect(await average(now), now.toISOString()).toBe(expected);
		},
	);

	it.each([
		["200 days", "2026-03-29"],
		["214 days", "2026-03-15"],
	])("rent on the 15th, on Oct 15, for an account %s old", async (_, first) => {
		// May to October: six rents of 600,000. April 15 is six months ago to the day.
		const average = await averageOf([
			[first, 1200],
			...monthly("15", 4, 10, 600_000),
		]);
		expect(await average(noon("2026-10-15"))).toBe(600_000);
	});

	it("goes back to the month's last day when that month is shorter", async () => {
		// Aug 31 less six months is Feb 28, which is out; Mar 1 is in. 6,000 / 6.
		const average = await averageOf([
			["2026-01-01", 40],
			["2026-02-28", 500],
			["2026-03-01", 6000],
			// Tomorrow's, entered already.
			["2026-09-01", 7000],
		]);
		for (const now of [midnight, noon, lastInstant])
			expect(await average(now("2026-08-31"))).toBe(1000);
	});
});

describe("a young account's average month", () => {
	// 90,000 spent on the first day. A month is 30.436875 days, and
	// 90,000 * 30.436875 = 2,739,318.75.
	it.each([
		// Less than a month counts as one.
		{ days: 1, first: "2026-10-14", expected: 90_000, was: 90_000 },
		// Still one: 30 is less than 30.436875, and 30.5 was more.
		{ days: 30, first: "2026-09-15", expected: 90_000, was: 89_813.73 },
		// 2,739,318.75 / 31, and / 31.5.
		{ days: 31, first: "2026-09-14", expected: 88_365.12, was: 86_962.5 },
		{ days: 45, first: "2026-08-31", expected: 60_873.75, was: 60_204.81 },
	])("$days days old", async ({ days, first, expected, was }) => {
		const average = await averageOf([[first, 90_000]]);
		for (const now of [midnight, noon, lastInstant])
			expect(await average(now("2026-10-15"))).toBe(expected);
		expect(Math.abs(expected - was)).toBeLessThan(expected / days);
	});

	it("moves on at midnight", async () => {
		const average = await averageOf([["2026-08-31", 90_000]]);
		expect(await average(lastInstant("2026-10-15"))).toBe(60_873.75);
		// 46 days: 2,739,318.75 / 46 = 59,550.4076.
		expect(await average(midnight("2026-10-16"))).toBe(59_550.41);
	});

	it("divides by six months at most", async () => {
		// 200 days old. Its first day is out of the six months: 90,000 / 6.
		const average = await averageOf([
			["2026-03-29", 500],
			["2026-10-01", 90_000],
		]);
		expect(await average(noon("2026-10-15"))).toBe(15_000);
	});
});

it("counts a dollar expense at the blue rate it was booked at", async () => {
	const { user, db } = await createTestUser();
	await fixtureDb.expense.create({
		data: {
			userId: user.id,
			title: "Books",
			amount: 20,
			currency: "USD",
			date: midnight("2026-10-01"),
			status: "FINALIZED",
			pricingSource: "MANUAL",
			exchangeRate: 1,
			amountInUSD: 20,
			rateType: "blue",
			homeCurrency: "ARS",
			homeRate: 1500,
			homeAmount: 30_000,
		},
	});
	vi.setSystemTime(noon("2026-10-15"));
	// 14 days old, so one month: 20 * 1,500.
	expect(await runwayStats(db, user.id, "ARS", ZONE)).toEqual({
		averageMonthlySpend: 30_000,
		monthsActive: 1,
	});
});
