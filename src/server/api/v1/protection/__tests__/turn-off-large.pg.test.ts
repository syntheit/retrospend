/**
 * A turn-off with a lot to bring back: the rows go in inserts no larger than
 * their cap, whatever a phone sent, and reading them may take longer than an
 * ordinary transaction.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { contract } from "@retrospend/api-contract";
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { INSERT_CAPS } from "~/server/services/protection/insert-batches";
import { cleanUpKeys } from "~/server/services/protection/switch-test-support";
import { holdLock } from "~/test/locks";
import { endsWithProtectionOff } from "~/test/protected-accounts";
import { adminDb, expectBody } from "../../core/__tests__/harness";
import { stage, turnOff } from "./switch-phone";
import { protectedSmall } from "./switch-small";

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

/** The length of the rows of every insert that went through the real delegates. */
const inserts = vi.hoisted(() => [] as number[][]);
vi.mock("~/server/services/protection/records", async (importOriginal) => {
	const real =
		await importOriginal<
			typeof import("~/server/services/protection/records")
		>();
	const delegateOf: typeof real.delegateOf = (tx, model) => {
		const delegate = real.delegateOf(tx, model);
		return new Proxy(delegate, {
			get(target, key) {
				const method = Reflect.get(target, key);
				if (key !== "createMany") return method;
				return (args: { data: object[] }) => {
					inserts.push(args.data.map((row) => JSON.stringify(row).length));
					return (method as (a: object) => unknown).call(target, args);
				};
			},
		});
	};
	return { ...real, delegateOf };
});
beforeEach(() => {
	inserts.length = 0;
});
afterAll(cleanUpKeys);

describe("a turn-off", () => {
	it("inserts long rows in parts that stay under the cap, and stores them all", async () => {
		const { userId, phone, rows, of } = await protectedSmall();
		const expense = of("Expense");
		const long = Array.from(
			{ length: 5 },
			(): WireRecord => ({
				...expense,
				row: {
					...expense.row,
					id: randomUUID(),
					description: "x".repeat(INSERT_CAPS.bytes * 0.4),
				},
			}),
		);
		const all = [...rows, ...long];
		await stage(phone, all);
		await expectBody(await turnOff(phone, all), contract.protection.turnOff);
		expect(await adminDb.expense.count({ where: { userId } })).toBe(6);
		const totals = inserts.map((batch) => batch.reduce((a, b) => a + b, 0));
		expect(Math.max(...totals)).toBeGreaterThan(INSERT_CAPS.bytes * 0.7);
		expect(Math.max(...totals)).toBeLessThanOrEqual(INSERT_CAPS.bytes);
	});

	it("waits for the one before it, holding nothing meanwhile", async () => {
		const [first, second] = [await protectedSmall(), await protectedSmall()];
		for (const s of [first, second]) await stage(s.phone, s.rows);
		// Requests sent while the lock is held must not count as inside its transaction.
		const asRequest = AsyncLocalStorage.snapshot();
		let later: Promise<Response> | undefined;
		let isDone = false;
		const res = await holdLock(
			(tx) =>
				tx.$queryRaw`SELECT 1 FROM "user" WHERE "id" = ${first.userId} FOR NO KEY UPDATE`,
			async () => {
				// The first is at its commit. The second would be through in a moment.
				later = asRequest(() => turnOff(second.phone, second.rows)).finally(
					() => {
						isDone = true;
					},
				);
				await new Promise((r) => setTimeout(r, 2_500));
				expect(isDone).toBe(false);
				expect(inserts).toEqual([]);
				// Its rows and its account are free: another page still goes in.
				await asRequest(() => stage(second.phone, second.rows.slice(0, 1)));
				await asRequest(() => stage(second.phone, second.rows.slice(0, 1)));
			},
			() => turnOff(first.phone, first.rows),
		);
		await expectBody(res, contract.protection.turnOff);
		await expectBody((await later) as Response, contract.protection.turnOff);
	});

	it("goes through when reading the rows takes longer than five seconds", async () => {
		const { phone, rows } = await protectedSmall();
		await stage(phone, rows);
		const res = await holdLock(
			(tx) =>
				tx.$executeRaw`LOCK TABLE "protection_restore_row" IN ACCESS EXCLUSIVE MODE`,
			() => new Promise((done) => setTimeout(done, 5_500)),
			() => turnOff(phone, rows),
		);
		await expectBody(res, contract.protection.turnOff);
	});
});
