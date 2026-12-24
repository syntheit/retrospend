// Catches: a personal rule that reads the zone of the process it runs in. The
// server runs in UTC and a phone in its owner's zone, and both run this code.
import { addMonthsClamped, previousDueDay } from "@retrospend/domain/recurring";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "~prisma";
import { AmortizationService } from "../amortization.service";
import { ExpenseService } from "../expense.service";
import { findDuplicateExpense } from "../expense-duplicate";

vi.mock("~/server/db", () => ({ db: {} }));

const before = process.env.TZ;
beforeEach(() => {
	process.env.TZ = "America/New_York";
	// 22:00 on July 31 there, August 1 in UTC.
	expect(new Date("2026-08-01T02:00:00Z").getDate()).toBe(31);
});
afterEach(() => {
	process.env.TZ = before;
	vi.useRealTimers();
});

/** A client that answers nothing and keeps the `where` of each read. */
function asked() {
	const wheres: { date?: { gte?: Date; lte?: Date } }[] = [];
	const read = async (args: { where: (typeof wheres)[number] }) => {
		wheres.push(args.where);
		return null;
	};
	const db = {
		expense: { findFirst: read, findMany: read },
	} as unknown as PrismaClient;
	return { db, wheres };
}

describe("in a process that is not in UTC", () => {
	it("spreads an expense over the same instants of each month", () => {
		const parts = new AmortizationService({} as PrismaClient).calculateSplits(
			new Date("2026-08-31T03:00:00Z"),
			"30",
			"30",
			4,
		);
		// The clocks change on November 1 there; no part moves by an hour.
		expect(parts.map((p) => p.date.toISOString())).toEqual([
			"2026-08-31T03:00:00.000Z",
			"2026-09-30T03:00:00.000Z",
			"2026-10-31T03:00:00.000Z",
			"2026-11-30T03:00:00.000Z",
		]);
	});

	it("steps months in the zone it is told", () => {
		const midnight = new Date("2026-10-15T04:00:00Z");
		expect(addMonthsClamped(midnight, 1, "UTC").toISOString()).toBe(
			"2026-11-15T04:00:00.000Z",
		);
		expect(
			addMonthsClamped(midnight, 1, "America/New_York").toISOString(),
		).toBe("2026-11-15T05:00:00.000Z");
	});

	it("names the due day before the clocks change", () => {
		const due = {
			nextDueDate: new Date("2026-03-31T00:00:00Z"),
			anchorDay: 31,
		};
		const previous = (frequency: "WEEKLY" | "MONTHLY") =>
			previousDueDay({ ...due, frequency }, "IN");
		expect(previous("MONTHLY")).toBe("2026-02-28");
		expect(previous("WEEKLY")).toBe("2026-03-24");
	});

	it("names the due day the same east of UTC", () => {
		process.env.TZ = "Asia/Tokyo";
		expect(
			previousDueDay(
				{
					nextDueDate: new Date("2026-03-01T00:00:00Z"),
					anchorDay: 1,
					frequency: "MONTHLY",
				},
				"IN",
			),
		).toBe("2026-02-01");
	});

	it("looks for a duplicate and lists a day over the UTC day", async () => {
		const { db, wheres } = asked();
		const date = new Date("2026-08-01T02:00:00Z");
		await findDuplicateExpense(db, "me", { title: "x", amount: "1", date });
		await new ExpenseService(db).getExpensesByDate("me", date);
		for (const where of wheres)
			expect(where.date).toEqual({
				gte: new Date("2026-08-01T00:00:00.000Z"),
				lte: new Date("2026-08-01T23:59:59.999Z"),
			});
		expect(wheres).toHaveLength(2);
	});
});
