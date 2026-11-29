/**
 * Migration 20261128100000_category_scope_project_members: a project member
 * who is not on a split reads the category it is filed under. The behavior is
 * pinned by category-shown-agree.pg.test.ts; this file covers the rollback
 * snippet: it runs twice, the migration then applies twice, and the earlier
 * migration 20261127300000_category_owner_policy (its policies, its pair
 * function, its record) is left alone.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { inRolledBackTransaction } from "~/test/rolled-back-sql";
import { REPO_ROOT } from "~/test/uiRules/paths";

const read = (path: string) => readFileSync(join(REPO_ROOT, path), "utf8");
const NAME = "20261128100000_category_scope_project_members";
const POLICY = "20261127300000_category_owner_policy";

type Q = {
	query: (sql: string) => Promise<{ rows: Record<string, unknown>[] }>;
};

const state = async (client: Q) => {
	const one = async (sql: string) =>
		(await client.query(sql)).rows[0]?.n as number;
	const def = (
		await client.query(
			"SELECT pg_get_functiondef('categories_shown_to()'::regprocedure) AS def",
		)
	).rows[0]?.def as string;
	return {
		readsProjects: def.includes("project_participant"),
		record: await one(
			`SELECT count(*)::int AS n FROM _prisma_migrations WHERE migration_name = '${NAME}'`,
		),
		policyRecord: await one(
			`SELECT count(*)::int AS n FROM _prisma_migrations WHERE migration_name = '${POLICY}'`,
		),
		policies: await one(
			"SELECT count(*)::int AS n FROM pg_policies WHERE schemaname = 'public' AND tablename = 'category'",
		),
		idsFunction: await one(
			"SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'category_ids_existing'",
		),
		pairFunction: await one(
			"SELECT count(*)::int AS n FROM pg_proc WHERE proname = 'category_shown_on_split'",
		),
		appMayExecute: (
			await client.query(
				"SELECT has_function_privilege('retrospend_app', 'categories_shown_to()', 'EXECUTE') AS ok",
			)
		).rows[0]?.ok as boolean,
	};
};

describe("the rollback snippet", () => {
	it("puts back the set of splits a person is on, twice, and the migration brings the project members back, twice", async () => {
		const snippet = read(`prisma/rollback/${NAME}.sql`);
		const migration = read(`prisma/migrations/${NAME}/migration.sql`);
		await inRolledBackTransaction(async (client) => {
			expect(await state(client)).toMatchObject({
				readsProjects: true,
				record: 1,
			});
			await client.query(snippet);
			await client.query(snippet);
			expect(await state(client)).toMatchObject({
				readsProjects: false,
				record: 0,
				idsFunction: 0,
				appMayExecute: true,
			});
			await client.query(migration);
			await client.query(migration);
			expect(await state(client)).toMatchObject({
				readsProjects: true,
				idsFunction: 1,
				appMayExecute: true,
			});
		});
	}, 120_000);

	it("leaves the owner policy migration alone", async () => {
		const snippet = read(`prisma/rollback/${NAME}.sql`);
		await inRolledBackTransaction(async (client) => {
			const before = await state(client);
			await client.query(snippet);
			await client.query(snippet);
			const after = await state(client);
			expect(after).toMatchObject({
				policyRecord: before.policyRecord,
				policies: before.policies,
				pairFunction: before.pairFunction,
			});
			expect(after.policyRecord).toBe(1);
			expect(after.policies).toBe(2);
			expect(after.pairFunction).toBe(1);
		});
	}, 120_000);
});
