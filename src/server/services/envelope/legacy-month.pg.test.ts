/**
 * Which old limits come over (legacy-month.ts): the ones the old budget page
 * showed for this month, by the script and by the first read alike. It listed
 * the rows of the month on screen and no others, so limits from any other month
 * must not come back as a budget. Clocks are fixed: 25 December 2026.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { needsYou } from "~/server/services/needs-you";
import { adminDb, fixtureDb } from "~/test/pg-harness";
import { endsWithProtectionOff } from "~/test/protected-accounts";
import { seedUser } from "./__tests__/pg-fixture";
import { arsBlueUser } from "./__tests__/setup-undo-fixture";
import { migrateUsers, needsAttention } from "./legacy-migrate.batch";
import { getMonth } from "./read.service";

endsWithProtectionOff();

const DEC_25 = new Date("2026-12-25T15:00:00Z");
const BA = "America/Argentina/Buenos_Aires";

/** What the old server wrote: midnight on the 1st in its own zone. */
const period = (month: string) => {
	const [y, m] = month.split("-").map(Number) as [number, number];
	return new Date(y, m - 1, 1);
};

type Limit = [month: string, amount: string, currency?: string];

async function person(
	limits: Limit[],
	user: { timeZone?: string; fiscalMonthStartDay?: number } = {},
	seeded = seedUser(),
) {
	const { user: u } = await seeded;
	await adminDb.user.update({
		where: { id: u.id },
		data: { timeZone: "UTC", fiscalMonthStartDay: 1, ...user },
	});
	for (const [i, [month, amount, currency]] of limits.entries()) {
		const category = await fixtureDb.category.create({
			data: { name: `Limit ${i}`, color: "blue", userId: u.id },
		});
		await adminDb.budget.create({
			data: {
				userId: u.id,
				categoryId: category.id,
				amount,
				currency: currency ?? "USD",
				type: "FIXED",
				period: period(month),
			},
		});
	}
	return u.id;
}

const script = (userId: string, now: Date, apply = true) =>
	migrateUsers(adminDb, {
		apply,
		now,
		userIds: [userId],
		runId: `test-${randomUUID()}`,
	});
const books = (userId: string) =>
	adminDb.budgetBook.count({ where: { createdById: userId } });
/** What each envelope got this month, by name, in minor units; null with no budget. */
async function opened(userId: string, now: Date, zone = "UTC") {
	const m = await getMonth(userId, undefined, now, zone);
	return (
		m &&
		Object.fromEntries(
			m.groups
				.flatMap((g) => g.envelopes)
				.filter((e) => e.assigned.minor !== 0)
				.map((e) => [e.name, e.assigned.minor]),
		)
	);
}

/** The script (dry and applied), the first read of Budget and Needs you all leave the person without a budget. */
async function staysWithout(userId: string, now: Date, zone = "UTC") {
	const rows = () =>
		adminDb.budget.findMany({ where: { userId }, orderBy: { id: "asc" } });
	const before = await rows();
	for (const apply of [false, true]) {
		const { reports } = await script(userId, now, apply);
		expect(reports.map((r) => r.status)).toEqual(["NOT_THIS_MONTH"]);
		expect(needsAttention(reports)).toBe(0);
	}
	expect(await opened(userId, now, zone)).toBeNull();
	const list = await needsYou(adminDb, userId, { timeZone: zone, now });
	expect(list.items.filter((i) => i.group === "budget")).toEqual([]);
	expect(await books(userId)).toBe(0);
	expect(before.length).toBeGreaterThan(0);
	expect(await rows()).toEqual(before);
}

describe("limits for this month", () => {
	it("come over by the script, and only this month's", async () => {
		const id = await person([
			["2026-12", "500.00"],
			["2026-11", "900.00"],
			["2026-04", "70.00"],
		]);
		const { reports } = await script(id, DEC_25);
		expect(reports[0]).toMatchObject({
			status: "MIGRATED",
			// The one limit, and Everything else, which every moved budget has.
			envelopes: 2,
			beforeMinor: 50_000,
			fundedMinor: 50_000,
		});
		expect(await opened(id, DEC_25)).toEqual({ "Limit 0": 50_000 });
	});

	it("come over by the first read, the same way", async () => {
		const id = await person([
			["2026-12", "500.00"],
			["2026-11", "900.00"],
		]);
		expect(await opened(id, DEC_25)).toEqual({ "Limit 0": 50_000 });
		expect(await books(id)).toBe(1);
	});
});

describe("limits from other months only", () => {
	it("used last month only: no budget", async () => {
		await staysWithout(await person([["2026-11", "500.00"]]), DEC_25);
	});

	it("abandoned since April: no budget", async () => {
		const id = await person([
			["2026-03", "400.00"],
			["2026-04", "500.00"],
		]);
		await staysWithout(id, DEC_25);
	});

	it("planned ahead for January: no budget in December, theirs in January", async () => {
		const id = await person([["2027-01", "500.00"]]);
		await staysWithout(id, DEC_25);
		expect(await opened(id, new Date("2027-01-02T12:00:00Z"))).toEqual({
			"Limit 0": 50_000,
		});
	});
});

describe("an ARS home at the blue rate", () => {
	it("this month's pesos and dollars come over", async () => {
		const id = await person(
			[
				["2026-12", "150000.00", "ARS"],
				["2026-12", "100.00", "USD"],
				["2026-11", "999.00", "USD"],
			],
			{},
			arsBlueUser(),
		);
		// 100.00 USD at blue 1,468 is ARS 146,800.00.
		expect(await opened(id, DEC_25)).toEqual({
			"Limit 0": 15_000_000,
			"Limit 1": 14_680_000,
		});
	});

	it("last month's do not", async () => {
		const id = await person(
			[
				["2026-11", "150000.00", "ARS"],
				["2026-11", "100.00", "USD"],
			],
			{},
			arsBlueUser(),
		);
		await staysWithout(id, DEC_25);
	});
});

describe("where the month turns", () => {
	it("at midnight of the first day in the person's zone, not the server's", async () => {
		// 23:59 on 31 December in Buenos Aires is January already in UTC.
		const lastMinute = new Date("2027-01-01T02:59:00Z");
		const firstMinute = new Date("2027-01-01T03:00:00Z");
		const december = () => person([["2026-12", "500.00"]], { timeZone: BA });
		expect(await opened(await december(), lastMinute, BA)).toEqual({
			"Limit 0": 50_000,
		});
		await staysWithout(await december(), firstMinute, BA);
	});

	it("on the person's own start day", async () => {
		// From the 15th on: 10 December is still their November.
		const dec10 = new Date("2026-12-10T12:00:00Z");
		const from15 = { fiscalMonthStartDay: 15 };
		expect(
			await opened(await person([["2026-11", "500.00"]], from15), dec10),
		).toEqual({ "Limit 0": 50_000 });
		await staysWithout(await person([["2026-12", "500.00"]], from15), dec10);
	});
});
