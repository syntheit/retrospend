/**
 * 20261224200000_protection_restore: the restore writes whole tables in the
 * inventory's order, so every foreign key between them must point back at a
 * table already written or be one the commit can defer. The keys are read from
 * the catalog, so a new one that would break a turn-off fails here.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	SEALED_COLUMNS,
	SEALED_MODELS,
	SEALED_TABLES,
	type SealedModel,
} from "@retrospend/api-contract/protection-inventory";
import { describe, expect, it } from "vitest";
import { DELETE_ORDER } from "~/server/services/protection/turn-on";
import { adminDb } from "~/test/pg-harness";
import { inRolledBackTransaction } from "~/test/rolled-back-sql";
import { REPO_ROOT } from "~/test/uiRules/paths";

const NAME = "20261224200000_protection_restore";
const read = (path: string) => readFileSync(join(REPO_ROOT, path), "utf8");
const modelOf = new Map<string, SealedModel>(
	SEALED_MODELS.map((m) => [SEALED_TABLES[m].table, m]),
);

const foreignKeys = () =>
	adminDb.$queryRaw<
		{
			name: string;
			from: string;
			to: string;
			columns: string[];
			deferrable: boolean;
		}[]
	>`
		SELECT c.conname AS name, f.relname AS "from", t.relname AS "to", c.condeferrable AS deferrable,
		       (SELECT array_agg(a.attname::text ORDER BY k.n)
		          FROM unnest(c.conkey) WITH ORDINALITY k(num, n)
		          JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.num) AS columns
		FROM pg_constraint c
		JOIN pg_class f ON f.oid = c.conrelid
		JOIN pg_class t ON t.oid = c.confrelid
		WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace`;

describe("the foreign keys of a restore", () => {
	it("each points at a table written before, or can be deferred, and nothing else is deferrable", async () => {
		const wrong: string[] = [];
		const deferred: string[] = [];
		for (const key of await foreignKeys()) {
			if (key.deferrable) deferred.push(key.name);
			const [from, to] = [modelOf.get(key.from), modelOf.get(key.to)];
			if (!from || !to) continue;
			const back = SEALED_MODELS.indexOf(to) < SEALED_MODELS.indexOf(from);
			if (back === key.deferrable) wrong.push(key.name);
		}
		expect(wrong).toEqual([]);
		expect(deferred).toHaveLength(9);
	});

	it("each is a reference the inventory knows, so a row can only name rows sent with it", async () => {
		const missing: string[] = [];
		for (const key of await foreignKeys())
			for (const [model, { table, columns, refs }] of Object.entries({
				...SEALED_TABLES,
				...SEALED_COLUMNS,
			})) {
				const [column = ""] = key.columns;
				if (table !== key.from || !Object.hasOwn(columns, column)) continue;
				if (column === "id") continue;
				if (!Object.hasOwn(refs, column)) missing.push(`${model}.${column}`);
			}
		expect(missing).toEqual([]);
	});
});

/**
 * References a delete empties row by row although their table goes later, and
 * why that stays cheap. Everything else must be gone before what it names:
 * emptying 100,000 references takes minutes (turn-on.ts, `DELETE_ORDER`).
 */
const EMPTIED: Readonly<Record<string, string>> = {
	transfer_fromAccountId_fkey: "emptied up front, in parts",
	transfer_toAccountId_fkey: "emptied up front, in parts",
	envelope_wealthAccountId_fkey: "an envelope names an account at most once",
	envelope_targetLiabilityId_fkey: "an envelope names an account at most once",
	budget_book_startingBalanceExpenseId_fkey: "one a book",
	envelope_group_mainEnvelopeId_fkey: "one a group, gone with the book",
	envelope_groupId_fkey: "gone with the book in the same statement",
};

describe("the order a turn-on deletes in", () => {
	const actions = () =>
		adminDb.$queryRaw<
			{ name: string; from: string; to: string; action: string; led: boolean }[]
		>`
			SELECT c.conname AS name, f.relname AS "from", t.relname AS "to", c.confdeltype::text AS action,
			       EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.conrelid AND i.indpred IS NULL
			                 AND i.indkey[0] = ANY(c.conkey)) AS led
			FROM pg_constraint c
			JOIN pg_class f ON f.oid = c.conrelid
			JOIN pg_class t ON t.oid = c.confrelid
			WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace`;

	it("takes a table before the ones it names, or says why emptying its references is cheap", async () => {
		const keys = await actions();
		expect([...DELETE_ORDER].sort()).toEqual([...SEALED_MODELS].sort());
		const own = (table: string) =>
			DELETE_ORDER.indexOf(modelOf.get(table) as SealedModel);
		// A row also goes with whatever it cascades from.
		const goneAt = (table: string): number =>
			Math.min(
				own(table),
				...keys
					.filter(
						(k) => k.from === table && k.action === "c" && modelOf.has(k.to),
					)
					.map((k) => own(k.to)),
			);
		const late = keys
			.filter((k) => k.action === "n" && modelOf.has(k.from))
			.filter((k) => modelOf.has(k.to) && goneAt(k.from) >= own(k.to))
			.map((k) => k.name);
		expect(late.sort()).toEqual(Object.keys(EMPTIED).sort());
	});

	it("finds what names an expense by an index: there are too many expenses to read a table for each", async () => {
		const unindexed = (await actions())
			.filter((k) => ["expense", "transfer"].includes(k.to) && !k.led)
			.map((k) => k.name);
		expect(unindexed).toEqual([]);
	});
});

describe("the rollback", () => {
	it("takes the table and the deferral away, twice, and the migration brings them back, twice", async () => {
		const snippet = read(`prisma/rollback/${NAME}.sql`);
		const migration = read(`prisma/migrations/${NAME}/migration.sql`);
		await inRolledBackTransaction(async (client) => {
			const state = async () =>
				(
					await client.query(`SELECT
						to_regclass('protection_restore_row') IS NOT NULL AS staging,
						(SELECT count(*)::int FROM pg_constraint WHERE contype = 'f' AND condeferrable) AS deferrable,
						(SELECT count(*)::int FROM _prisma_migrations WHERE migration_name = '${NAME}') AS record`)
				).rows[0];
			expect(await state()).toEqual({
				staging: true,
				deferrable: 9,
				record: 1,
			});
			await client.query(snippet);
			await client.query(snippet);
			expect(await state()).toEqual({
				staging: false,
				deferrable: 0,
				record: 0,
			});
			await client.query(migration);
			await client.query(migration);
			expect(await state()).toEqual({
				staging: true,
				deferrable: 9,
				record: 0,
			});
		});
	});
});
