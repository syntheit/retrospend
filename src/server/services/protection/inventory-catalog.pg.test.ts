/**
 * P09 against the live database: the unit test (inventory.test.ts) reads
 * prisma/schema.prisma, which does not know a table or column made in raw SQL.
 * This one walks the catalog, so nothing that can hold a row is left out.
 */
import {
	SEALED_TABLES,
	type SealedTable,
} from "@retrospend/api-contract/protection-inventory";
import {
	DROPPED_TABLES,
	KEPT_TABLES,
	RAW_TABLES,
} from "@retrospend/api-contract/protection-inventory-plain";
import { expect, it } from "vitest";
import { adminDb } from "~/test/pg-harness";

it("P09: names every table and column the database has", async () => {
	const live = await adminDb.$queryRaw<{ name: string; columns: string[] }[]>`
		SELECT CASE WHEN n.nspname = 'public' THEN c.relname ELSE n.nspname || '.' || c.relname END AS name,
		       array_agg(a.attname::text ORDER BY a.attname::text) AS columns
		FROM pg_class c
		JOIN pg_namespace n ON n.oid = c.relnamespace
		JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
		WHERE c.relkind IN ('r', 'p', 'm', 'f') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
		  AND n.nspname NOT LIKE 'pg_toast%'
		GROUP BY 1`;
	const listed: Record<string, readonly string[]> = Object.fromEntries([
		...Object.values<SealedTable>(SEALED_TABLES).map((t) => [
			t.table,
			[...Object.keys(t.columns), ...Object.keys(t.rebuilt ?? {})],
		]),
		...[...Object.values(KEPT_TABLES), ...Object.values(DROPPED_TABLES)].map(
			(t) => [t.table, t.columns],
		),
		...Object.entries(RAW_TABLES).map(([name, t]) => [name, t.columns]),
	]);
	const sorted = (columns: readonly string[]) => [...columns].sort();
	expect(
		Object.fromEntries(live.map((t) => [t.name, sorted(t.columns)])),
	).toEqual(
		Object.fromEntries(
			Object.entries(listed).map(([name, columns]) => [name, sorted(columns)]),
		),
	);
});
