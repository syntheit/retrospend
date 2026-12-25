// Catches: runway counted from the present instant, which moved the figure
// between two readings a second apart, and its days read in another zone than
// the user's (the process's, or UTC).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "~prisma";
import { runwayStats } from "./runway";

const ZONE = "America/Argentina/Buenos_Aires";

const spentItems = vi.hoisted(() => vi.fn());
vi.mock("~/server/services/figures/spent", () => ({ spentItems }));
vi.mock("~/server/exchange-rates", () => ({
	findExchangeRate: async () => ({ rate: "1500", type: "blue" }),
}));
vi.mock("~/server/services/shared-expense-integration", () => ({
	getExcludedProjectIds: async () => [],
}));

const before = process.env.TZ;
beforeEach(() => {
	process.env.TZ = "America/New_York";
	vi.useFakeTimers({ toFake: ["Date"] });
	spentItems.mockReset();
	// ARS 60,000 and USD 20 at blue 1,500: ARS 90,000.
	spentItems.mockResolvedValue([
		{ currency: "ARS", amount: "60000", amountInUSD: "40", count: 1 },
		{ currency: "USD", amount: "20", amountInUSD: "20", count: 1 },
	]);
});
afterEach(() => {
	process.env.TZ = before;
	vi.useRealTimers();
});

/** The figure for an account whose first expense is at `oldest`, read at `now`. */
function at(now: string, oldest: string | null) {
	vi.setSystemTime(new Date(now));
	const db = {
		expense: {
			findFirst: async () => oldest && { date: new Date(oldest) },
		},
	} as unknown as PrismaClient;
	return runwayStats(db, "me", "ARS", ZONE);
}

describe("runway", () => {
	it("reads six whole months of the user's days, whatever zone the process is in", async () => {
		// Aug 31 at 02:00 in UTC is Aug 30 in Buenos Aires (UTC-3). Six months
		// back is Feb 28, which begins there at 03:00 in UTC; Aug 30 ends at 03:00.
		await at("2026-08-31T02:00:00.000Z", null);
		expect(spentItems.mock.calls[0]?.[1]).toMatchObject({
			date: {
				gte: new Date("2026-02-28T03:00:00.000Z"),
				lte: new Date("2026-08-31T02:59:59.999Z"),
			},
		});
	});

	it("is one figure from midnight to midnight, and another the next day", async () => {
		// First expense Aug 30, 45 days before Oct 14: a month is 30.436875 days,
		// so 90,000 * 30.436875 / 45 = 60,873.75.
		const oldest = "2026-08-30T03:00:00.000Z";
		for (const now of [
			"2026-10-14T03:00:00.000Z",
			"2026-10-14T15:00:00.000Z",
			"2026-10-14T15:00:05.000Z",
			// Already Oct 15 in UTC.
			"2026-10-15T02:59:59.999Z",
		])
			expect(await at(now, oldest), now).toEqual({
				averageMonthlySpend: 60873.75,
				monthsActive: 1,
			});
		// 46 days: 90,000 * 30.436875 / 46 = 59,550.4076.
		expect(
			(await at("2026-10-15T03:00:00.000Z", oldest)).averageMonthlySpend,
		).toBe(59550.41);
	});

	it("divides by one month at least and six at most", async () => {
		const now = "2026-10-14T15:00:00.000Z";
		const week = await at(now, "2026-10-07T03:00:00.000Z");
		expect(week).toEqual({ averageMonthlySpend: 90000, monthsActive: 1 });
		expect(await at(now, null)).toEqual(week);
		expect(await at(now, "2024-01-01T03:00:00.000Z")).toEqual({
			averageMonthlySpend: 15000,
			monthsActive: 6,
		});
	});
});
