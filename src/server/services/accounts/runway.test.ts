// Catches: the six months of runway counted in the zone of the process, which
// is UTC on a server and the owner's own on a phone.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PrismaClient } from "~prisma";
import { runwayStats } from "./runway";

const spentItems = vi.hoisted(() => vi.fn(async (..._: unknown[]) => []));
vi.mock("~/server/services/figures/spent", () => ({ spentItems }));
vi.mock("~/server/exchange-rates", () => ({
	findExchangeRate: async () => null,
}));
vi.mock("~/server/services/shared-expense-integration", () => ({
	getExcludedProjectIds: async () => [],
}));

const before = process.env.TZ;
beforeEach(() => {
	process.env.TZ = "America/New_York";
	vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
	process.env.TZ = before;
	vi.useRealTimers();
});

it("starts six months back in UTC whatever zone the process is in", async () => {
	// Aug 31 at 02:00 in UTC, still Aug 30 in New York. Six months back in UTC
	// is Feb 28 at 02:00 (the month has no 31st); stepped in New York it would
	// be Feb 28 at 22:00, 03:00 on Mar 1 in UTC.
	const now = new Date("2026-08-31T02:00:00.000Z");
	vi.setSystemTime(now);
	const db = {
		expense: { findFirst: async () => null },
	} as unknown as PrismaClient;
	await runwayStats(db, "me", "ARS");
	expect(spentItems.mock.calls.map((call) => call[1])).toEqual([
		expect.objectContaining({
			date: { gte: new Date("2026-02-28T02:00:00.000Z"), lte: now },
		}),
	]);
});
