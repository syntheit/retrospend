/**
 * 20261227100000_category_stays_until_commit: `category_ids_existing` holds
 * what it names. What that is for is in src/test/attack/race-undo.pg.test.ts;
 * here, the lock itself, and that the migration and its rollback repeat.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { userTransaction } from "~/server/db-tx";
import { existingCategoryIds } from "~/server/services/category/existing.sql";
import { adminDb, createTestUser, fixtureDb } from "~/test/pg-harness";
import { inRolledBackTransaction } from "~/test/rolled-back-sql";
import { REPO_ROOT } from "~/test/uiRules/paths";

const NAME = "20261227100000_category_stays_until_commit";
const read = (path: string) => readFileSync(join(REPO_ROOT, path), "utf8");

describe("category_ids_existing", () => {
	it("keeps another person's category until the caller commits, and names none that is gone", async () => {
		const { user: owner } = await createTestUser();
		const { user, db } = await createTestUser();
		const { id } = await fixtureDb.category.create({
			data: { userId: owner.id, name: "Food", color: "teal" },
		});
		await userTransaction(db, user.id, async (tx) => {
			expect(await existingCategoryIds(tx, [id, "none"])).toEqual([{ id }]);
			await expect(
				adminDb.$transaction(async (other) => {
					await other.$executeRaw`SET LOCAL lock_timeout = '50ms'`;
					await other.$executeRaw`DELETE FROM "category" WHERE "id" = ${id}`;
				}),
			).rejects.toThrow(/lock timeout/);
		});
		await adminDb.category.delete({ where: { id } });
		await userTransaction(db, user.id, async (tx) => {
			expect(await existingCategoryIds(tx, [id])).toEqual([]);
		});
	});

	it("only reads again after the rollback, and the migration applies twice", async () => {
		await inRolledBackTransaction(async (client) => {
			const volatility = async () =>
				(
					await client.query(
						`SELECT provolatile AS v FROM pg_proc WHERE proname = 'category_ids_existing'`,
					)
				).rows[0].v;
			expect(await volatility()).toBe("v");
			for (let i = 0; i < 2; i++) {
				await client.query(read(`prisma/rollback/${NAME}.sql`));
				expect(await volatility()).toBe("s");
			}
			expect(
				(
					await client.query(
						`SELECT 1 FROM "_prisma_migrations" WHERE "migration_name" = $1`,
						[NAME],
					)
				).rowCount,
			).toBe(0);
			for (let i = 0; i < 2; i++) {
				await client.query(read(`prisma/migrations/${NAME}/migration.sql`));
				expect(await volatility()).toBe("v");
			}
		});
	});
});
