/**
 * The migration that adds budget_book."leftProjects" and its rollback snippet:
 * each runs twice, and after the snippet the next start applies the migration
 * again. Inside a transaction that is rolled back.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { inRolledBackTransaction } from "~/test/rolled-back-sql";
import { REPO_ROOT } from "~/test/uiRules/paths";

const NAME = "20261227100000_left_projects";
const read = (path: string) => readFileSync(join(REPO_ROOT, path), "utf8");

it("adds the column, takes it out and adds it again", async () => {
	const migration = read(`prisma/migrations/${NAME}/migration.sql`);
	const snippet = read(`prisma/rollback/${NAME}.sql`);
	await inRolledBackTransaction(async (client) => {
		const found = async () => {
			const { rows } = await client.query<{ column: number; applied: number }>(
				`SELECT (SELECT count(*)::int FROM information_schema.columns
				          WHERE table_name = 'budget_book' AND column_name = 'leftProjects') AS "column",
				        (SELECT count(*)::int FROM _prisma_migrations
				          WHERE migration_name = $1) AS "applied"`,
				[NAME],
			);
			return rows[0];
		};
		expect(await found()).toEqual({ column: 1, applied: 1 });
		for (let i = 0; i < 2; i++) {
			await client.query(snippet);
			expect(await found()).toEqual({ column: 0, applied: 0 });
		}
		for (let i = 0; i < 2; i++) {
			await client.query(migration);
			expect(await found()).toEqual({ column: 1, applied: 0 });
		}
	});
});
