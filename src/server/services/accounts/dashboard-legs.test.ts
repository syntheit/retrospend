import { describe, expect, it, vi } from "vitest";
import { loadDashboardLegs } from "./dashboard-legs";

const leg = (
	accountId: string,
	amount: number,
	date: string,
	createdAt = date,
) => ({
	accountId,
	amount,
	date: new Date(`${date}T00:00:00Z`),
	createdAt: new Date(`${createdAt}T00:00:00Z`),
});

async function load(legs: ReturnType<typeof leg>[]) {
	const db = {
		accountLeg: { findMany: vi.fn().mockResolvedValue(legs) },
		assetRateType: { findMany: vi.fn().mockResolvedValue([]) },
	};
	return loadDashboardLegs(db as never, "u");
}

describe("dashboard legs onTop", () => {
	// Date ascending, as the query returns them.
	const legs = [
		leg("a", 10, "2026-03-01"),
		leg("a", 3, "2026-03-01", "2026-03-06"),
		leg("b", 1000, "2026-03-02"),
		leg("a", 5, "2026-03-05"),
		leg("a", 7, "2026-03-09"),
	];

	it("counts only the account's own legs up to the day", async () => {
		const l = await load(legs);

		expect(l.onTop("a", "CASH", null, "2026-03-05").toString()).toBe("18");
		// Legs after the day are not counted: 03-05 and 03-09 are still ahead.
		expect(l.onTop("a", "CASH", null, "2026-03-02").toString()).toBe("13");
		expect(l.onTop("b", "CASH", null, "2026-03-05").toString()).toBe("1000");
		expect(l.onTop("c", "CASH", null, "2026-03-05").toString()).toBe("0");
	});

	it("skips legs a held snapshot already includes", async () => {
		const l = await load(legs);
		const held = {
			date: new Date("2026-03-05T00:00:00Z"),
			recordedAt: new Date("2026-03-05T12:00:00Z"),
		};

		// 03-01 (created before the snapshot) and 03-05 are in it; the leg
		// created after it counts, and so does 03-09.
		expect(l.onTop("a", "CASH", held, "2026-03-09").toString()).toBe("10");
	});

	it("has a point day for every account's legs", async () => {
		const l = await load(legs);

		expect([...l.days].sort()).toEqual([
			"2026-03-01",
			"2026-03-02",
			"2026-03-05",
			"2026-03-09",
		]);
	});
});
