/**
 * Whose frozen values a device is given. The server's filter
 * (budget-block.ts ownFrozen: split_part(key, '|', 1) among the caller's
 * expense ids) and the domain's parser (rowIdOfFrozenKey) both read the first
 * segment of a frozen key, and sealing (the sealed frozen values plan, decision
 * 1) depends on them agreeing. The expected set is built from the parser and the
 * expense table, never from the SQL under test.
 */
import { randomUUID } from "node:crypto";
import {
	frozenKey,
	rowIdOfFrozenKey,
} from "@retrospend/domain/envelope/valuer";
import { dec } from "@retrospend/domain/precise-decimal";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { userTransaction } from "~/server/db-tx";
import { adminDb, createTestUser, fixtureDb } from "~/test/pg-harness";
import { Prisma } from "~prisma";
import { ownFrozen } from "./budget-block";
import {
	startClock,
	stopClock,
	type World,
	world,
} from "./budget-block-test-support";

beforeAll(startClock);
afterAll(stopClock);

const expense = (userId: string, id: string) =>
	fixtureDb.expense.create({
		data: {
			id,
			userId,
			title: "Row",
			amount: new Prisma.Decimal("10"),
			currency: "USD",
			date: new Date("2026-11-06T15:00:00Z"),
			amountInUSD: new Prisma.Decimal("10"),
			exchangeRate: new Prisma.Decimal("1"),
			pricingSource: "MANUAL",
			direction: "OUT",
			entryKind: "STANDARD",
		},
	});

/** The key the valuer makes for a USD 10 row with this id, in the book's blue month. */
const keyOf = (id: string) =>
	frozenKey(
		{ id, amount: dec("10"), currency: "USD", amountInUSD: dec("10") },
		"2026-11-06",
		"blue",
	);

async function shipped(w: World) {
	return new Set(
		(
			await userTransaction(adminDb, w.userId, (tx) =>
				ownFrozen(tx, w.bookId, w.userId),
			)
		).map((r) => r.key),
	);
}

describe("the frozen values a device is given", () => {
	it("are the keys whose first segment is one of the caller's expense ids, as the domain parser reads it", async () => {
		const w = await world();
		const other = await createTestUser();
		const tag = randomUUID().slice(0, 8);
		const own = [
			`${tag}-cuid-clx9a8b7c6d5e4f3g2h1i0j9k`,
			randomUUID(),
			`${tag}-50%_off`,
			`${tag}-back\\slash`,
			`${tag}-idé😀`,
			// Both bar cases at once: "p|q" reads as the own expense "p", and "x|y" reads as "x", which is nobody's.
			`${tag}-p`,
			`${tag}-p|q`,
			`${tag}-x|y`,
		];
		for (const id of own) await expense(w.userId, id);
		const theirs = `${tag}-theirs`;
		await expense(other.user.id, theirs);

		const keys = [
			...own.map(keyOf),
			keyOf(theirs),
			// A share or split event: the id is a participant row's, which is no expense.
			keyOf(`${tag}-participant`),
			// An own id further along the key is not its owner.
			`${tag}-other|USD|10|10|${own[0]}|blue`,
			keyOf(`${tag}-nobody`),
		];
		await adminDb.budgetRowValue.createMany({
			data: keys.map((key, i) => ({
				bookId: w.bookId,
				key,
				minor: BigInt(1000 + i),
				approximate: false,
			})),
		});

		const ids = new Set(
			(
				await adminDb.expense.findMany({
					where: { userId: w.userId },
					select: { id: true },
				})
			).map((e) => e.id),
		);
		const expected = new Set(keys.filter((k) => ids.has(rowIdOfFrozenKey(k))));
		const got = await shipped(w);
		expect([...got].sort()).toEqual([...expected].sort());
		// The test can fail both ways: it ships something and it holds something back.
		expect(got.size).toBeGreaterThan(0);
		expect(got.size).toBeLessThan(keys.length);
		// The bar ids, by hand: "p|q" is shipped as "p", "x|y" is held back.
		expect(got.has(keyOf(`${tag}-p|q`))).toBe(true);
		expect(got.has(keyOf(`${tag}-x|y`))).toBe(false);
		expect(got.has(keyOf(theirs))).toBe(false);
	});
});
