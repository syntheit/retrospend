/** Taking rows without waiting, and waiting for one that somebody holds. What it is for is in src/test/attack/race-halfway.pg.test.ts. */
import { describe, expect, it } from "vitest";
import { TransactionTimeoutError } from "~/server/db-tx";
import { holdLock } from "~/test/locks";
import { adminDb, createTestUser, fixtureDb } from "~/test/pg-harness";
import { Prisma } from "~prisma";
import { RowHeldError, takeRows, waitForRow } from "./held-rows";

const TABLE = Prisma.raw('"category"');

async function rows() {
	const { user } = await createTestUser();
	const ids: string[] = [];
	for (const name of ["Food", "Bus", "Rent"])
		ids.push(
			(
				await fixtureDb.category.create({
					data: { userId: user.id, name, color: "teal" },
				})
			).id,
		);
	const take = () =>
		adminDb.$transaction((tx) =>
			takeRows(tx, TABLE, Prisma.sql`"userId" = ${user.id}`, "UPDATE"),
		);
	return { held: ids[1] as string, take };
}

describe("the rows a switch needs", () => {
	it("are counted when nobody holds one", async () => {
		const { take } = await rows();
		expect(await take()).toBe(3);
	});

	it("are not waited for: the held one is named, and waiting for it ends with whoever holds it", async () => {
		const { held, take } = await rows();
		let order = "";
		await adminDb.$transaction(async (tx) => {
			// What a foreign key takes.
			await tx.$queryRaw`SELECT 1 FROM "category" WHERE "id" = ${held} FOR KEY SHARE`;
			const error = await take().catch((e: unknown) => e);
			expect(error).toBeInstanceOf(RowHeldError);
			await expect(
				waitForRow((error as RowHeldError).row, 50),
			).rejects.toBeInstanceOf(TransactionTimeoutError);
		});
		await holdLock(
			(tx) =>
				tx.$queryRaw`SELECT 1 FROM "category" WHERE "id" = ${held} FOR KEY SHARE`,
			async () => {
				order += "holder ";
			},
			async () => {
				const error = await take().catch((e: unknown) => e);
				await waitForRow((error as RowHeldError).row, 10_000);
				order += "waiter";
			},
		);
		expect(order).toBe("holder waiter");
		expect(await take()).toBe(3);
	});
});
