/**
 * 20261227300000_no_personal_statistics: Postgres samples nothing that a
 * person typed, no amount and no JSON of the tables protection seals or
 * empties. The columns are read from where the code keeps them, so a new one
 * fails here until a migration turns its statistics off.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	SEALED_COLUMNS,
	SEALED_TABLES,
} from "@retrospend/api-contract/protection-inventory";
import { DROPPED_TABLES } from "@retrospend/api-contract/protection-inventory-plain";
import { describe, expect, it } from "vitest";
import { FIELD_MAP } from "~/server/crypto/fields";
import { adminDb, withSuperuser } from "~/test/pg-harness";
import { inRolledBackTransaction } from "~/test/rolled-back-sql";
import { REPO_ROOT } from "~/test/uiRules/paths";
import { readSchema } from "../prisma-schema";

const NAME = "20261227300000_no_personal_statistics";
const read = (path: string) => readFileSync(join(REPO_ROOT, path), "utf8");

const schema = new Map(readSchema().map((m) => [m.name, m.fields]));
const typed = (model: string, types: readonly string[]) =>
	(schema.get(model) ?? [])
		.filter((f) => types.includes(f.type))
		.map((f) => f.name);

/** Every `table.column` that may hold no statistics. */
const PERSONAL = [
	...Object.values(FIELD_MAP).flatMap(({ table, columns }) =>
		Object.keys(columns).map((c) => `${table}.${c}`),
	),
	...Object.entries(SEALED_TABLES).flatMap(([model, { table }]) =>
		typed(model, ["Decimal", "Json"]).map((c) => `${table}.${c}`),
	),
	...Object.values(SEALED_COLUMNS).flatMap(({ table, columns }) =>
		Object.entries(columns)
			.filter(([, type]) => /^(Decimal|Json)/.test(type))
			.map(([c]) => `${table}.${c}`),
	),
	...Object.entries(DROPPED_TABLES).flatMap(([model, { table }]) =>
		typed(model, ["Json"]).map((c) => `${table}.${c}`),
	),
	// A notice names people and says amounts.
	"notification.title",
	"notification.body",
	"notification.data",
];

const SAMPLED = `
	SELECT c.relname || '.' || a.attname AS name
	FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
	WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
	  AND a.attnum > 0 AND NOT a.attisdropped
	  AND COALESCE(a.attstattarget, -1) <> 0`;

describe("columns with something personal", () => {
	it("are found: text, amounts and JSON", () => {
		expect(PERSONAL).toEqual(
			expect.arrayContaining([
				"expense.title",
				"expense.amount",
				"budget_draft.lines",
				"user.monthlyIncome",
				"idempotency_key.responseBody",
				"protection_restore_row.rowText",
			]),
		);
	});

	it("are never sampled", async () => {
		const sampled = new Set(
			(await adminDb.$queryRawUnsafe<{ name: string }[]>(SAMPLED)).map(
				(r) => r.name,
			),
		);
		// The search itself works: a date is sampled.
		expect(sampled).toContain("expense.date");
		expect(PERSONAL.filter((c) => sampled.has(c))).toEqual([]);
	});

	it("are in no index over an expression either, which has statistics of its own", async () => {
		const rows = await adminDb.$queryRaw<{ def: string }[]>`
			SELECT pg_get_indexdef(indexrelid) AS "def" FROM pg_index
			WHERE indexprs IS NOT NULL AND indrelid::regclass::text NOT LIKE 'pg_%'`;
		// The one there is holds the id of a payment.
		expect(
			rows.map((r) => r.def).filter((d) => !d.includes("'paymentGroupId'")),
		).toEqual([]);
	});
});

describe("the migration", () => {
	it("takes away the samples there are, empty table or not; the rollback has them made again; both repeat", async () => {
		await inRolledBackTransaction(async (client) => {
			const migration = read(`prisma/migrations/${NAME}/migration.sql`);
			const rollback = read(`prisma/rollback/${NAME}.sql`);
			const sampled = async () => {
				const { rows } = await client.query(
					`SELECT most_common_vals::text || coalesce(histogram_bounds::text, '') AS v
					 FROM pg_stats WHERE tablename = 'project' AND attname = 'name'`,
				);
				return JSON.stringify(rows);
			};
			await client.query(rollback);
			await client.query(rollback);
			await client.query(
				`INSERT INTO "user" ("id", "name", "email", "username", "updatedAt") VALUES ('u-stats', 'N', 'u-stats@pg-test.invalid', 'u_stats', now())`,
			);
			await client.query(
				`INSERT INTO "project" ("id", "name", "createdById", "updatedAt")
				 SELECT 'p-stats-' || g, 'Secret trip', 'u-stats', now() FROM generate_series(1, 50) g`,
			);
			await client.query(`ANALYZE "project"`);
			expect(await sampled()).toContain("Secret trip");
			// Deleting the rows and analyzing again leaves them: why the target alone is not enough.
			await client.query(`DELETE FROM "project"`);
			await client.query(`ANALYZE "project"`);
			expect(await sampled()).toContain("Secret trip");
			await client.query(migration);
			await client.query(migration);
			expect(await sampled()).not.toContain("Secret trip");
			const { rows } = await client.query(
				`SELECT to_regclass('pending_statistics') IS NOT NULL AS "table"`,
			);
			expect(rows[0]).toEqual({ table: true });
		});
	});

	it("leaves the columns as they were: type, default, nullability and collation", async () => {
		const columns = `
			SELECT c.relname, a.attname, format_type(a.atttypid, a.atttypmod) AS type,
			       a.attnotnull, a.attcollation::regcollation::text AS collation,
			       pg_get_expr(d.adbin, d.adrelid) AS "default"
			FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
			LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
			WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
			  AND a.attnum > 0 AND NOT a.attisdropped AND c.relname <> 'pending_statistics'
			ORDER BY 1, 2`;
		const constraints = `
			SELECT conrelid::regclass::text AS t, conname, pg_get_constraintdef(oid) AS def, convalidated
			FROM pg_constraint WHERE connamespace = 'public'::regnamespace
			  AND conrelid::regclass::text <> 'pending_statistics' ORDER BY 1, 2`;
		const indexes = `
			SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public'
			  AND tablename <> 'pending_statistics' ORDER BY 1`;
		await inRolledBackTransaction(async (client) => {
			const state = async () => ({
				columns: (await client.query(columns)).rows,
				constraints: (await client.query(constraints)).rows,
				indexes: (await client.query(indexes)).rows,
			});
			await client.query(read(`prisma/rollback/${NAME}.sql`));
			const before = await state();
			await client.query(read(`prisma/migrations/${NAME}/migration.sql`));
			expect(await state()).toEqual(before);
		});
	});

	it("leaves no value of such a column in the catalog", async () => {
		await adminDb.$executeRaw`ANALYZE`;
		const kept = await withSuperuser(async (client) =>
			(
				await client.query<{ name: string }>(`
					SELECT s.starelid::regclass::text || '.' || a.attname AS name
					FROM pg_statistic s JOIN pg_attribute a
					  ON a.attrelid = s.starelid AND a.attnum = s.staattnum`)
			).rows.map((r) => r.name.replaceAll('"', "")),
		);
		expect(kept.filter((c) => PERSONAL.includes(c))).toEqual([]);
	});
});
