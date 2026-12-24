/**
 * The database's own guard for a protected account
 * (20261224100000_protection_guard). What must be guarded is the inventory's
 * list; what is guarded is read from the trigger catalog. The behavior tests run
 * on an account with a row in every sealed table (seed-rest.ts), so each guarded
 * table is really tried.
 *
 * P25: the database refuses a plain personal row for a protected account.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	SEALED_MODELS,
	SEALED_TABLES,
	type SealedTable,
} from "@retrospend/api-contract/protection-inventory";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createUserScopedDb } from "~/server/db";
import {
	fullAccount,
	setProtection,
} from "~/server/services/protection/switch-test-support";
import { anonymizeAndDeleteUser } from "~/server/services/user-deletion.service";
import type { ParityLedger } from "~/test/parity/ledger";
import {
	dropParityRates,
	type RateSeed,
	seedParityRates,
} from "~/test/parity/rates";
import { adminDb, createTestUser } from "~/test/pg-harness";
import { inRolledBackTransaction } from "~/test/rolled-back-sql";
import { REPO_ROOT } from "~/test/uiRules/paths";
import { Prisma } from "~prisma";

const NAME = "20261224100000_protection_guard";
const read = (path: string) => readFileSync(join(REPO_ROOT, path), "utf8");
const specOf = (model: string): SealedTable =>
	(SEALED_TABLES as Record<string, SealedTable>)[model] as SealedTable;

/** The rows of a sealed table one user owns, as a WHERE clause, by the inventory's rule. */
function ownedBy(spec: SealedTable, userId: string): Prisma.Sql {
	const plain = spec.plainRows
		? Prisma.sql` AND ${Prisma.raw(`"${spec.plainRows.column}"`)}::text <> ${spec.plainRows.value}`
		: Prisma.empty;
	if (spec.owner === "user") return Prisma.sql`"userId" = ${userId}${plain}`;
	const books = Prisma.sql`(SELECT "id" FROM "budget_book" WHERE "createdById" = ${userId})`;
	return spec.owner === "creator"
		? Prisma.sql`"id" IN ${books}`
		: Prisma.sql`"bookId" IN ${books}`;
}

const table = (name: string) => Prisma.raw(`"${name}"`);

let rates: RateSeed;
let ledger: ParityLedger;

beforeAll(async () => {
	rates = await seedParityRates(30);
	ledger = (await fullAccount()).ledger;
}, 180_000);

afterAll(async () => {
	await dropParityRates(rates);
});

describe("which tables the database guards", () => {
	it("P25: has the guard on every sealed table, with the owner rule the inventory names", async () => {
		const found = await adminDb.$queryRaw<
			{ tbl: string; def: string; enabled: string }[]
		>`
			SELECT c.relname AS tbl, pg_get_triggerdef(t.oid) AS def, t.tgenabled::text AS enabled
			FROM pg_trigger t
			JOIN pg_class c ON c.oid = t.tgrelid
			JOIN pg_proc p ON p.oid = t.tgfoid
			WHERE p.proname = 'protection_guard_row' AND NOT t.tgisinternal`;
		const expected = new Map(
			SEALED_MODELS.map((model) => {
				const spec = specOf(model);
				const when = spec.plainRows
					? `WHEN ((new.${spec.plainRows.column} <> '${spec.plainRows.value}'::"Page")) `
					: "";
				return [
					spec.table,
					`CREATE TRIGGER protection_guard BEFORE INSERT OR UPDATE ON public.${spec.table} FOR EACH ROW ${when}EXECUTE FUNCTION protection_guard_row('${spec.owner}')`,
				];
			}),
		);
		// Rebuilt by the server, never sealed: its marks are dropped, not refused.
		expected.set(
			"budget_dirty",
			"CREATE TRIGGER protection_guard BEFORE INSERT OR UPDATE ON public.budget_dirty FOR EACH ROW EXECUTE FUNCTION protection_guard_row('book', 'skip')",
		);
		expect(Object.fromEntries(found.map((t) => [t.tbl, t.def]))).toEqual(
			Object.fromEntries(expected),
		);
		expect(new Set(found.map((t) => t.enabled))).toEqual(new Set(["O"]));
	});
});

describe("P25: a protected account", () => {
	it("P25: is refused an insert and an update on every sealed table, and allowed both while OFF", async () => {
		const { userId } = ledger;
		const attempts = async () => {
			const out: Record<string, string> = {};
			for (const model of SEALED_MODELS) {
				const spec = specOf(model);
				const own = ownedBy(spec, userId);
				const key = Prisma.raw(`"${spec.key[0]}"`);
				for (const [kind, sql] of [
					[
						"insert",
						// The row as it is: refused before its key is found taken.
						Prisma.sql`INSERT INTO ${table(spec.table)} SELECT * FROM ${table(spec.table)} WHERE ${own} LIMIT 1 ON CONFLICT DO NOTHING`,
					],
					[
						"update",
						Prisma.sql`UPDATE ${table(spec.table)} SET ${key} = ${key} WHERE ${own}`,
					],
				] as const) {
					out[`${spec.table} ${kind}`] = await adminDb
						.$transaction(async (tx) => {
							const [seeded] = await tx.$queryRaw<{ n: number }[]>`
								SELECT count(*)::int AS n FROM ${table(spec.table)} WHERE ${own}`;
							if (!seeded?.n) return "no row to try";
							await tx.$executeRaw(sql);
							return "stored";
						})
						.catch((error: unknown) =>
							/Advanced protection is on/.test(String(error))
								? "refused"
								: String(error),
						);
				}
			}
			return out;
		};
		const each = (answer: string) =>
			Object.fromEntries(
				SEALED_MODELS.flatMap((m) => [
					[`${specOf(m).table} insert`, answer],
					[`${specOf(m).table} update`, answer],
				]),
			);
		await setProtection(userId, "ON");
		expect(await attempts()).toEqual(each("refused"));
		await setProtection(userId, "OFF");
		expect(await attempts()).toEqual(each("stored"));
	}, 60_000);

	it("P25: is refused as the app role too, on its own row", async () => {
		const { user, db } = await createTestUser();
		await setProtection(user.id, "ON");
		await expect(
			db.needsYouSnooze.create({
				data: { id: "n1", userId: user.id, itemId: "x", until: new Date() },
			}),
		).rejects.toThrow(/Advanced protection is on/);
		expect(
			await adminDb.needsYouSnooze.count({ where: { userId: user.id } }),
		).toBe(0);
	});

	it("P25: is refused a row by a writer whose snapshot is older than the state, however the state changed", async () => {
		const { user } = await createTestUser();
		const writer = new Client({ connectionString: process.env.DATABASE_URL });
		await writer.connect();
		try {
			await writer.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
			// Takes the snapshot, in which the state is OFF.
			await writer.query(`SELECT 1 FROM "needs_you_snooze"`);
			await setProtection(user.id, "ON");
			await expect(
				writer.query(
					`INSERT INTO "needs_you_snooze" ("id", "userId", "itemId", "until") VALUES ('late', $1, 'x', now())`,
					[user.id],
				),
			).rejects.toThrow(/could not serialize/);
		} finally {
			await writer.end();
		}
	});

	it("P25: cannot hold an income, its currency or its default accounts on the user row", async () => {
		const { user } = await createTestUser();
		await setProtection(user.id, "ON");
		for (const data of [
			{ monthlyIncome: 10 },
			{ monthlyIncomeCurrency: "ARS" },
			{ defaultAccounts: { ARS: "a1" } },
		])
			await expect(
				adminDb.user.update({ where: { id: user.id }, data }),
				Object.keys(data)[0],
			).rejects.toThrow(/user_protected_columns_check/);
		// What sign-in and shared costs need still changes.
		await adminDb.user.update({
			where: { id: user.id },
			data: { homeCurrency: "ARS" },
		});
	});

	it("keeps the profile page background writable: the one page setting that stays", async () => {
		const { user } = await createTestUser();
		await setProtection(user.id, "ON");
		const db = createUserScopedDb(user.id);
		await db.userPageSetting.create({
			data: { userId: user.id, page: "PROFILE", settings: {} },
		});
		await expect(
			db.userPageSetting.create({
				data: { userId: user.id, page: "WEALTH", settings: {} },
			}),
		).rejects.toThrow(/Advanced protection is on/);
	});

	it("a budget mark for a protected book is dropped, so another person's shared write goes through", async () => {
		const { userId, bookId } = ledger;
		await setProtection(userId, "ON");
		try {
			await adminDb.$executeRaw`DELETE FROM "budget_dirty" WHERE "bookId" = ${bookId}`;
			await adminDb.$executeRaw`INSERT INTO "budget_dirty" ("bookId", "fromMonth") VALUES (${bookId}, 0)`;
			expect(await adminDb.budgetDirty.count({ where: { bookId } })).toBe(0);
		} finally {
			await setProtection(userId, "OFF");
		}
		await adminDb.$executeRaw`INSERT INTO "budget_dirty" ("bookId", "fromMonth") VALUES (${bookId}, 0)`;
		expect(await adminDb.budgetDirty.count({ where: { bookId } })).toBe(1);
	});
});

describe("who a budget book belongs to", () => {
	it("is its creator while it is personal and theirs alone, and nobody once it is shared", async () => {
		const { user } = await createTestUser();
		const { user: other } = await createTestUser();
		const make = (isPersonal: boolean) =>
			adminDb.budgetBook.create({
				data: {
					currency: "ARS",
					isPersonal,
					startDate: new Date("2026-01-01T00:00:00Z"),
					startMonth: 202601,
					createdById: user.id,
					members: { create: { userId: user.id } },
				},
			});
		const [own, household] = [await make(true), await make(false)];
		const ownerOf = async (id: string) =>
			(
				await adminDb.$queryRaw<{ owner: string | null }[]>`
					SELECT protection_book_owner(${id}) AS owner`
			)[0]?.owner;
		expect(await ownerOf(own.id)).toBe(user.id);
		expect(await ownerOf(household.id)).toBeNull();
		expect(await ownerOf("gone")).toBeNull();
		await adminDb.budgetMember.create({
			data: { bookId: own.id, userId: other.id, role: "VIEWER" },
		});
		expect(await ownerOf(own.id)).toBeNull();
		// Shared data stays writable while a member is protected.
		await setProtection(user.id, "ON");
		await adminDb.envelopeGroup.create({
			data: { bookId: household.id, name: "Home", sortOrder: 1 },
		});
	});
});

describe("what must still pass", () => {
	it("an account deletion, whose cascades null references on guarded rows, in either state", async () => {
		const { ledger: doomed } = await fullAccount(4);
		await anonymizeAndDeleteUser(adminDb, doomed.userId, "x@y.invalid", null);
		expect(
			await adminDb.expense.count({ where: { userId: doomed.userId } }),
		).toBe(0);
		const { user } = await createTestUser();
		await setProtection(user.id, "ON");
		await anonymizeAndDeleteUser(adminDb, user.id, "x@y.invalid", null);
		expect(await adminDb.user.count({ where: { id: user.id } })).toBe(0);
	}, 120_000);
});

describe("an account deletion on a restored database", () => {
	it("passes when the category goes before the expense, as the order of the constraints decides", async () => {
		await inRolledBackTransaction(async (client) => {
			// Cascades run in the order the constraints were made, and a restored
			// dump makes them in another one. Made again, this one runs last.
			const { def } = (
				await client.query(
					`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'expense_userId_fkey'`,
				)
			).rows[0];
			await client.query(
				`ALTER TABLE "expense" DROP CONSTRAINT "expense_userId_fkey"`,
			);
			await client.query(
				`ALTER TABLE "expense" ADD CONSTRAINT "expense_userId_fkey" ${def}`,
			);
			await client.query(
				`INSERT INTO "user" ("id", "name", "username", "email") VALUES ('u-gone', 'x', 'u-gone', 'u-gone@pg-test.invalid')`,
			);
			await client.query(
				`INSERT INTO "category" ("id", "name", "color", "userId") VALUES ('c-gone', 'x', 'teal', 'u-gone')`,
			);
			await client.query(
				`INSERT INTO "expense" ("id", "userId", "title", "amount", "currency", "date", "categoryId", "amountInUSD", "exchangeRate", "pricingSource", "updatedAt")
				 VALUES ('e-gone', 'u-gone', 'x', 1, 'USD', now(), 'c-gone', 1, 1, 'manual', now())`,
			);
			await client.query(`DELETE FROM "user" WHERE "id" = 'u-gone'`);
			expect(
				(
					await client.query(
						`SELECT count(*)::int AS n FROM "expense" WHERE "id" = 'e-gone'`,
					)
				).rows[0].n,
			).toBe(0);
		});
	});
});

describe("the rollback", () => {
	it("takes the triggers, the functions and the check away, twice, and the migration brings them back, twice", async () => {
		const snippet = read(`prisma/rollback/${NAME}.sql`);
		const migration = read(`prisma/migrations/${NAME}/migration.sql`);
		await inRolledBackTransaction(async (client) => {
			const count = async () =>
				(
					await client.query(`SELECT
						(SELECT count(*)::int FROM pg_trigger WHERE tgname = 'protection_guard') AS triggers,
						(SELECT count(*)::int FROM pg_proc WHERE proname IN ('protection_guard_row', 'protection_book_owner')) AS functions,
						(SELECT count(*)::int FROM pg_constraint WHERE conname = 'user_protected_columns_check') AS checks,
						(SELECT count(*)::int FROM _prisma_migrations WHERE migration_name = '${NAME}') AS record`)
				).rows[0];
			const all = {
				triggers: SEALED_MODELS.length + 1,
				functions: 2,
				checks: 1,
			};
			expect(await count()).toEqual({ ...all, record: 1 });
			await client.query(snippet);
			await client.query(snippet);
			expect(await count()).toEqual({
				triggers: 0,
				functions: 0,
				checks: 0,
				record: 0,
			});
			await client.query(migration);
			await client.query(migration);
			expect(await count()).toEqual({ ...all, record: 0 });
		});
	});
});
