/**
 * 20261227300000_no_personal_statistics: Postgres keeps no samples of a
 * person's own values. In every table a turn-on empties, a column has its
 * statistics off unless it is harmless: by what the catalog says it is (an id,
 * a date, a flag, an enum), or named with the reason in
 * sampled-columns.ts. So a new column of
 * any type fails here until somebody decides. What a turn-on then leaves in the
 * samples, with one person on the server: turn-on-statistics.pg.test.ts.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SEALED_COLUMNS } from "@retrospend/api-contract/protection-inventory";
import { describe, expect, it } from "vitest";
import { FIELD_MAP } from "~/server/crypto/fields";
import { adminDb, superUrl, withSuperuser } from "~/test/pg-harness";
import { inRolledBackTransaction } from "~/test/rolled-back-sql";
import { REPO_ROOT } from "~/test/uiRules/paths";
import { allColumns, NAMED, PERSONAL_TABLES } from "./sampled-columns";

const NAME = "20261227300000_no_personal_statistics";
const read = (path: string) => readFileSync(join(REPO_ROOT, path), "utf8");

/** Of the tables that stay: every free text, a person's income and accounts, and notices, which name people and say amounts. */
const ELSEWHERE = [
	...Object.values(FIELD_MAP).flatMap(({ table, columns }) =>
		Object.keys(columns).map((c) => `${table}.${c}`),
	),
	...Object.values(SEALED_COLUMNS).flatMap(({ table, columns }) =>
		Object.entries(columns)
			.filter(([, type]) => /^(Decimal|Json)/.test(type))
			.map(([c]) => `${table}.${c}`),
	),
	"notification.title",
	"notification.body",
	"notification.data",
];

describe("columns with something personal", () => {
	it("are never sampled in a table a turn-on empties: any column but a harmless one", async () => {
		const own = (await allColumns()).filter((c) =>
			PERSONAL_TABLES.includes(c.table),
		);
		expect(new Set(own.map((c) => c.table)).size).toBe(
			new Set(PERSONAL_TABLES).size,
		);
		expect(
			own
				.filter((c) => c.sampled && !c.plain && !NAMED.includes(c.name))
				.map((c) => c.name),
		).toEqual([]);
		// And no reason is given for a column that is not sampled, plain or gone.
		expect(
			NAMED.filter(
				(name) => !own.some((c) => c.name === name && c.sampled && !c.plain),
			),
		).toEqual([]);
	});

	it("are never sampled in the tables that stay", async () => {
		const all = await allColumns();
		const sampled = new Set(all.filter((c) => c.sampled).map((c) => c.name));
		expect(sampled).toContain("expense.date");
		expect(ELSEWHERE.filter((c) => sampled.has(c))).toEqual([]);
		expect(ELSEWHERE.filter((c) => !all.some((a) => a.name === c))).toEqual([]);
	});

	it("are in no statistics over several columns", async () => {
		expect(
			await adminDb.$queryRaw`SELECT stxname::text FROM pg_statistic_ext`,
		).toEqual([]);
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

const WORD = "Zyxplanted";
const AMOUNT = "712.47";
const WHOLE = "7124700";
/** In a column that may be sampled: shows that the search finds what is there. */
const CURRENCY = "ZZQ";

/** What goes into a column that somebody could type into, or that takes an amount. */
function planted(type: string): string {
	if (type.startsWith("json")) return `{"${WORD}": ${AMOUNT}}`;
	if (type.endsWith("[]")) return `["${WORD}"]`;
	if (/^(numeric|double)/.test(type)) return AMOUNT;
	return /^(bigint|integer|smallint)/.test(type) ? WHOLE : `"${WORD}"`;
}

/** Something for a harmless column that must have a value. */
function filler(type: string): string {
	if (/^(timestamp|date)/.test(type)) return `"2026-12-01"`;
	if (type === "boolean") return "false";
	return /^(numeric|double|bigint|integer|xid8)/.test(type) ? `"1"` : `"x"`;
}

describe("a server with one person, words and amounts in every column that takes one", () => {
	it("has none of them in its samples, while the rows are there or once they are gone", async () => {
		const own = (await allColumns()).filter((c) =>
			PERSONAL_TABLES.includes(c.table),
		);
		const filled: string[] = [];
		// The superuser, to put rows in without the triggers and the keys.
		await inRolledBackTransaction(async (client) => {
			await client.query("SET LOCAL session_replication_role = 'replica'");
			const found = async (value: string) =>
				(
					await client.query<{ name: string }>(
						`SELECT tablename || '.' || attname AS "name" FROM pg_stats s
						 WHERE strpos(s::text, $1) > 0
						 UNION SELECT statistics_name || ' (several)' FROM pg_stats_ext s
						 WHERE strpos(s::text, $1) > 0 ORDER BY 1`,
						[value],
					)
				).rows.map((r) => r.name);
			// Three letters also stand by chance in a sampled random key, so the
			// currency counts only as a whole value.
			const columnsWith = async (value: string) =>
				(
					await client.query<{ name: string }>(
						`SELECT tablename || '.' || attname AS "name" FROM pg_stats
						 WHERE $1 = ANY(most_common_vals::text::text[])
						    OR $1 = ANY(histogram_bounds::text::text[])
						    OR $1 = ANY(most_common_elems::text::text[])
						 ORDER BY 1`,
						[value],
					)
				).rows.map((r) => r.name);
			const search = async () => [
				...(await found(WORD)),
				...(await found(AMOUNT)),
				...(await found(WHOLE)),
			];

			const tables = [...new Set(own.map((c) => c.table))];
			const names = tables.map((t) => `"${t}"`).join(", ");
			// What may stand beside what in a row does not matter to a sample.
			const { rows: rules } = await client.query<{ drop: string }>(
				`SELECT format('ALTER TABLE %s DROP CONSTRAINT IF EXISTS %I CASCADE', conrelid::regclass, conname) AS "drop"
				 FROM pg_constraint WHERE contype IN ('c', 'p', 'u') AND conrelid::regclass::text = ANY($1)
				 UNION ALL SELECT format('DROP INDEX IF EXISTS %s CASCADE', indexrelid::regclass) FROM pg_index
				 WHERE indisunique AND indrelid::regclass::text = ANY($1)
				   AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conindid = indexrelid AND k.contype IN ('p', 'u'))`,
				[tables],
			);
			await client.query(`TRUNCATE ${names} CASCADE`);
			for (const { drop } of rules) await client.query(drop);
			for (const table of tables) {
				const cells = own
					.filter((c) => c.table === table)
					.flatMap(({ name, column, type, notNull, plain, label }) => {
						const value =
							name === "expense.currency"
								? `"${CURRENCY}"`
								: !plain && !NAMED.includes(name)
									? planted(type)
									: notNull && (label ? `"${label}"` : filler(type));
						if (value === planted(type)) filled.push(name);
						return value ? [`"${column}": ${value}`] : [];
					});
				await client.query(
					`INSERT INTO "${table}" SELECT (jsonb_populate_record(NULL::"${table}", $1::jsonb)).*
					 FROM generate_series(1, 60)`,
					[`{${cells.join(", ")}}`],
				);
			}
			await client.query(`ANALYZE ${names}`);
			expect(await columnsWith(CURRENCY)).toEqual(["expense.currency"]);
			expect(await search()).toEqual([]);

			// Her rows go, and nobody else has one: Postgres keeps what it had.
			await client.query(`TRUNCATE ${names} CASCADE`);
			await client.query(`ANALYZE ${names}`);
			expect(await columnsWith(CURRENCY)).toEqual(["expense.currency"]);
			expect(await search()).toEqual([]);
		}, superUrl());
		expect(filled).toEqual(
			expect.arrayContaining([
				"expense.title",
				"expense.amount",
				"budget_row_value.key",
				"budget_row_value.minor",
				"income_rule_run.fingerprint",
				"month_close.summary",
				"protection_restore_row.rowText",
			]),
		);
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

	it("leaves no value of a column whose statistics are off in the catalog", async () => {
		await adminDb.$executeRaw`ANALYZE`;
		const off = (await allColumns())
			.filter((c) => !c.sampled)
			.map((c) => c.name);
		const kept = await withSuperuser(async (client) =>
			(
				await client.query<{ name: string }>(`
					SELECT s.starelid::regclass::text || '.' || a.attname AS name
					FROM pg_statistic s JOIN pg_attribute a
					  ON a.attrelid = s.starelid AND a.attnum = s.staattnum`)
			).rows.map((r) => r.name.replaceAll('"', "")),
		);
		expect(kept.filter((c) => off.includes(c))).toEqual([]);
	});
});
