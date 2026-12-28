/**
 * 20261227200000_undo_stash_category: the rollback takes the table away and
 * the migration brings it back, each twice. What the table is for is in
 * src/test/attack/race-undo.pg.test.ts.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { userTransaction } from "~/server/db-tx";
import { adminDb, createTestUser, fixtureDb } from "~/test/pg-harness";
import { inRolledBackTransaction } from "~/test/rolled-back-sql";
import { REPO_ROOT } from "~/test/uiRules/paths";

const NAME = "20261227200000_undo_stash_category";
const read = (path: string) => readFileSync(join(REPO_ROOT, path), "utf8");

it("the database says whose category a row names, holds it, and takes no row without one", async () => {
	const { user: owner } = await createTestUser();
	const { user, db } = await createTestUser();
	const { id: categoryId } = await fixtureDb.category.create({
		data: { userId: owner.id, name: "Food", color: "teal" },
	});
	const stash = await adminDb.idempotencyKey.create({
		data: {
			userId: user.id,
			key: "a stash",
			requestHash: "none",
			expiresAt: new Date(Date.now() + 60_000),
		},
	});
	const row = { stashId: stash.id, userId: user.id, categoryOwnerId: user.id };
	await userTransaction(db, user.id, async (tx) => {
		await tx.undoStashCategory.createMany({
			data: [{ ...row, rowId: "a share", categoryId }],
		});
		await expect(
			adminDb.$transaction(async (other) => {
				await other.$executeRaw`SET LOCAL lock_timeout = '50ms'`;
				await other.$executeRaw`DELETE FROM "category" WHERE "id" = ${categoryId}`;
			}),
		).rejects.toThrow(/lock timeout/);
	});
	expect(
		await adminDb.undoStashCategory.findMany({
			where: { stashId: stash.id },
			select: { rowId: true, categoryOwnerId: true },
		}),
	).toEqual([{ rowId: "a share", categoryOwnerId: owner.id }]);
	await expect(
		userTransaction(db, user.id, (tx) =>
			tx.undoStashCategory.createMany({
				data: [{ ...row, rowId: "another", categoryId: "gone" }],
			}),
		),
	).rejects.toThrow();
});

it("the rollback and the migration repeat", async () => {
	await inRolledBackTransaction(async (client) => {
		const state = async () =>
			(
				await client.query(
					`SELECT to_regclass('undo_stash_category') IS NOT NULL AS "table",
						to_regproc('undo_stash_category_owner') IS NOT NULL AS "owner",
						(SELECT count(*)::int FROM _prisma_migrations WHERE migration_name = $1) AS "record"`,
					[NAME],
				)
			).rows[0];
		expect(await state()).toEqual({ table: true, owner: true, record: 1 });
		for (let i = 0; i < 2; i++) {
			await client.query(read(`prisma/rollback/${NAME}.sql`));
			expect(await state()).toEqual({ table: false, owner: false, record: 0 });
		}
		for (let i = 0; i < 2; i++) {
			await client.query(read(`prisma/migrations/${NAME}/migration.sql`));
			expect(await state()).toEqual({ table: true, owner: true, record: 0 });
		}
	});
});
