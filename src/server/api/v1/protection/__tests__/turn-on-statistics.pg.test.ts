/**
 * After a turn-on nothing of the account is left in the planner's statistics,
 * which plain SQL reads (pg_stats). What a person typed and their amounts were
 * never sampled; the ids, dates and currencies are sampled again from the rows
 * that are left, right after the commit or, when that fails, by the sweep.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { sweepSupportData } from "~/server/services/api-v1/retention-sweep";
import {
	REFRESHED_TABLES,
	refreshStatistics,
} from "~/server/services/protection/statistics";
import {
	addKeys,
	cleanUpKeys,
} from "~/server/services/protection/switch-test-support";
import { withSuperuser } from "~/test/pg-harness";
import { endsWithProtectionOff } from "~/test/protected-accounts";
import {
	adminDb,
	createTestUser,
	fixtureDb,
} from "../../core/__tests__/harness";
import { newPhone, protect } from "./switch-phone";

endsWithProtectionOff();
vi.setConfig({ testTimeout: 60_000 });

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));
vi.mock("~/env", async (importOriginal) => {
	const actual = await importOriginal<typeof import("~/env")>();
	return {
		...actual,
		env: new Proxy(actual.env, {
			get: (target, key) =>
				key === "ADVANCED_PROTECTION_ENABLED" ? true : Reflect.get(target, key),
		}),
	};
});

beforeAll(async () => {
	// Another file of this worker may have left a turn-on behind.
	await refreshStatistics();
});
afterAll(cleanUpKeys);

const TITLE = "Planted lunch at the corner";
const AMOUNT = "4711.23";

/** 200 expenses in one category, all alike, so that every sample would hold them; and one of somebody else's. */
async function person() {
	const { user } = await createTestUser();
	const { user: other } = await createTestUser();
	await addKeys(user.id);
	const filed = async (
		userId: string,
		title: string,
		amount: string,
		n: number,
	) => {
		const { id } = await fixtureDb.category.create({
			data: { userId, name: `${title} category`, color: "teal" },
		});
		await fixtureDb.expense.createMany({
			data: Array.from({ length: n }, () => ({
				userId,
				title,
				amount,
				currency: "ARS",
				date: new Date("2026-12-01T12:00:00Z"),
				amountInUSD: "3.00",
				exchangeRate: "1570.41",
				pricingSource: "manual",
				categoryId: id,
			})),
		});
		return id;
	};
	const category = await filed(user.id, TITLE, AMOUNT, 200);
	await filed(other.id, "Bus", "10", 5);
	return { userId: user.id, category };
}

/**
 * The columns whose samples hold `value`, as the superuser reads them. But for
 * the log of which row changed when, which keeps the ids themselves.
 */
const sampledIn = (value: string) =>
	withSuperuser(async (client) =>
		(
			await client.query<{ name: string }>(
				`SELECT tablename || '.' || attname AS "name" FROM pg_stats s
				 WHERE schemaname = 'public' AND tablename <> 'sync_change'
				   AND strpos(s::text, $1) > 0 ORDER BY 1`,
				[value],
			)
		).rows.map((r) => r.name),
	);
const pending = () => adminDb.pendingStatistics.count();
const analyzeAll = () => adminDb.$executeRaw`ANALYZE`;

describe("the statistics after turning on", () => {
	it("hold no title and no amount even before it, and no id of a category after it", async () => {
		const { userId, category } = await person();
		await analyzeAll();
		expect(await sampledIn(category)).toContain("expense.categoryId");
		expect(await sampledIn(TITLE)).toEqual([]);
		expect(await sampledIn(AMOUNT)).toEqual([]);

		await protect(await newPhone(userId));
		await vi.waitFor(async () => expect(await pending()).toBe(0), {
			timeout: 30_000,
		});
		expect(await sampledIn(category)).toEqual([]);
	});

	it("are made again by the sweep when a table was locked, and the turn-on is done all the same", async () => {
		const { userId, category } = await person();
		await analyzeAll();
		await withSuperuser(async (client) => {
			await client.query("BEGIN");
			// What a VACUUM holds: readers and writers pass, ANALYZE does not.
			await client.query(`LOCK TABLE "expense" IN SHARE UPDATE EXCLUSIVE MODE`);
			// Asserts that it answered 200.
			await protect(await newPhone(userId));
			expect(await refreshStatistics(50)).toBe(0);
			expect(await pending()).toBe(1);
			expect(await sampledIn(category)).toEqual(["expense.categoryId"]);
			await client.query("ROLLBACK");
		});
		expect((await sweepSupportData()).statistics).toBe(1);
		expect(await pending()).toBe(0);
		expect(await sampledIn(category)).toEqual([]);
	});

	it("are of every table a turn-on deletes from", async () => {
		expect(REFRESHED_TABLES).toEqual(
			expect.arrayContaining([
				"expense",
				"split_participant",
				"user",
				"idempotency_key",
				"audit_log_entry",
				"notification",
			]),
		);
		const there = await adminDb.$queryRaw<{ name: string }[]>`
			SELECT relname::text AS "name" FROM pg_class
			WHERE relkind = 'r' AND relnamespace = 'public'::regnamespace`;
		const names = there.map((t) => t.name);
		expect(REFRESHED_TABLES.filter((t) => !names.includes(t))).toEqual([]);
	});
});
