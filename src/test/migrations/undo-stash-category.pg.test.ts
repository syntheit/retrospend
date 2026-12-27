/**
 * 20261227200000_undo_stash_category: the rollback takes the table away and
 * the migration brings it back, each twice. What the table is for is in
 * src/test/attack/race-undo.pg.test.ts.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { inRolledBackTransaction } from "~/test/rolled-back-sql";
import { REPO_ROOT } from "~/test/uiRules/paths";

const NAME = "20261227200000_undo_stash_category";
const read = (path: string) => readFileSync(join(REPO_ROOT, path), "utf8");

it("the rollback and the migration repeat", async () => {
	await inRolledBackTransaction(async (client) => {
		const state = async () =>
			(
				await client.query(
					`SELECT to_regclass('undo_stash_category') IS NOT NULL AS "table",
						(SELECT count(*)::int FROM _prisma_migrations WHERE migration_name = $1) AS "record"`,
					[NAME],
				)
			).rows[0];
		expect(await state()).toEqual({ table: true, record: 1 });
		for (let i = 0; i < 2; i++) {
			await client.query(read(`prisma/rollback/${NAME}.sql`));
			expect(await state()).toEqual({ table: false, record: 0 });
		}
		for (let i = 0; i < 2; i++) {
			await client.query(read(`prisma/migrations/${NAME}/migration.sql`));
			expect(await state()).toEqual({ table: true, record: 0 });
		}
	});
});
