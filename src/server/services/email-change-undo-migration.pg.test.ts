/**
 * The migrations of the way back after an email change
 * (20261227100000_email_change_undo, 20261227200000_email_change_undo_held) and
 * their rollback snippets on real Postgres, in a transaction that always rolls
 * back, as the owner.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Client } from "pg";
import { expect, it } from "vitest";
import { createTestUser } from "~/test/pg-harness";
import { inRolledBackTransaction } from "~/test/rolled-back-sql";
import { REPO_ROOT } from "~/test/uiRules/paths";

const NAME = "20261227100000_email_change_undo";
const read = (path: string) => readFileSync(join(REPO_ROOT, path), "utf8");
const HELD = "20261227200000_email_change_undo_held";
const migration = (name = NAME) =>
	read(`prisma/migrations/${name}/migration.sql`);
const snippet = (name = NAME) => read(`prisma/rollback/${name}.sql`);

const one = async (client: Client, sql: string) =>
	(await client.query(sql)).rows[0];
const table = async (client: Client) =>
	(await one(client, `SELECT to_regclass('public.email_change_undo') AS t`)).t;

it("keeps every row the second time, and a row goes with its account", async () => {
	const { user } = await createTestUser();
	await inRolledBackTransaction(async (client) => {
		await client.query(
			`INSERT INTO "email_change_undo" ("tokenHash", "userId", "previousEmail", "expiresAt")
			 VALUES ('hash', $1, 'old@pg-test.invalid', now() + interval '7 days')`,
			[user.id],
		);
		await client.query(migration());
		await client.query(migration());
		const mine = `SELECT count(*)::int AS n FROM "email_change_undo" WHERE "tokenHash" = 'hash'`;
		expect((await one(client, mine)).n).toBe(1);
		await client.query(`DELETE FROM "user" WHERE "id" = $1`, [user.id]);
		expect((await one(client, mine)).n).toBe(0);
	});
}, 60_000);

it("is closed to the app role", async () => {
	await inRolledBackTransaction(async (client) => {
		const { rls, grants } = await one(
			client,
			`SELECT c.relrowsecurity AS rls,
			        has_table_privilege('retrospend_app', c.oid, 'SELECT, INSERT, UPDATE, DELETE') AS grants
			 FROM pg_class c WHERE c.oid = 'public.email_change_undo'::regclass`,
		);
		expect({ rls, grants }).toEqual({ rls: true, grants: false });
	});
});

it("rolls back twice, and the migration brings the table again", async () => {
	await inRolledBackTransaction(async (client) => {
		await client.query(snippet());
		await client.query(snippet());
		expect(await table(client)).toBeNull();
		expect(
			(
				await one(
					client,
					`SELECT count(*)::int AS n FROM _prisma_migrations WHERE migration_name = '${NAME}'`,
				)
			).n,
		).toBe(0);
		await client.query(migration());
		expect(await table(client)).toBe("email_change_undo");
	});
}, 60_000);

it("holds no address of a row from before the column, and rolls back twice", async () => {
	const { user } = await createTestUser();
	await inRolledBackTransaction(async (client) => {
		await client.query(snippet(HELD));
		await client.query(snippet(HELD));
		await client.query(
			`INSERT INTO "email_change_undo" ("tokenHash", "userId", "previousEmail", "expiresAt")
			 VALUES ('hash', $1, 'old@pg-test.invalid', now() + interval '7 days')`,
			[user.id],
		);
		await client.query(migration(HELD));
		await client.query(migration(HELD));
		expect(
			await one(
				client,
				`SELECT "held", "previousEmail" FROM "email_change_undo" WHERE "tokenHash" = 'hash'`,
			),
		).toEqual({ held: false, previousEmail: "old@pg-test.invalid" });
	});
}, 60_000);
