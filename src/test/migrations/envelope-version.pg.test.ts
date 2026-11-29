/**
 * envelope.version (migration 20261129100000_envelope_version). The catalog
 * tests build their lists from the schema and the trigger function in the
 * database, never from the migration's own text (AGENTS 6.8): the function
 * must name exactly ENVELOPE_VERSION_COLUMNS, and every scalar column of
 * Envelope sits in exactly one of that list and ENVELOPE_VERSION_SKIPPED. The
 * behavior tests write each column in turn, as the owner and as the app role,
 * and delete each foreign key's row. The rollback tests run the snippet twice
 * and migrate forward again.
 *
 * Hand-derived: a new envelope is version 0. A changed listed column is
 * OLD + 1 unless the writer already moved the version above OLD (then its
 * value stays). A write below OLD is refused. The name, limitUndo and the
 * stamps never move it.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	ENVELOPE_VERSION_COLUMNS,
	ENVELOPE_VERSION_SKIPPED,
	type EnvelopeVersionColumn,
	type EnvelopeVersionSkipped,
} from "@retrospend/domain/envelope/envelope-version";
import { beforeAll, describe, expect, it } from "vitest";
import { createUserScopedDb } from "~/server/db";
import {
	seedUser,
	setupInput,
} from "~/server/services/envelope/__tests__/pg-fixture";
import { setupEnvelopeBook } from "~/server/services/envelope/setup.mutation";
import { forUser } from "~/server/services/preview";
import { adminDb, fixtureDb } from "~/test/pg-harness";
import { readSchema } from "~/test/prisma-schema";
import { inRolledBackTransaction } from "~/test/rolled-back-sql";
import { REPO_ROOT } from "~/test/uiRules/paths";
import { Prisma } from "~prisma";

const read = (path: string) => readFileSync(join(REPO_ROOT, path), "utf8");
const NAME = "20261129100000_envelope_version";
const OTHERS = [
	"20261126100000_stamps_always_move",
	"20261127100000_account_version",
	"20261127200000_category_version",
];
const FN = "envelope_version_moves";

const model = readSchema().find((m) => m.name === "Envelope");
const modelNames = new Set(readSchema().map((m) => m.name));
/** The scalar columns of Envelope: no list, no relation. */
const columns = (model?.fields ?? [])
	.filter((f) => !f.list && !modelNames.has(f.type))
	.map((f) => f.name);

const functionSource = async () => {
	const [fn] = await adminDb.$queryRaw<{ src: string }[]>`
		SELECT prosrc AS src FROM pg_proc
		WHERE proname = ${FN} AND pronamespace = 'public'::regnamespace`;
	return fn?.src ?? "";
};

describe("which columns move the version", () => {
	it("the function names exactly ENVELOPE_VERSION_COLUMNS, on the old and the new side", async () => {
		const src = await functionSource();
		const named = (side: "OLD" | "NEW") =>
			[
				...new Set(
					[...src.matchAll(new RegExp(`${side}\\."(\\w+)"`, "g"))]
						.map((m) => m[1] as string)
						.filter((c) => c !== "version"),
				),
			].sort();
		const expected = [...ENVELOPE_VERSION_COLUMNS].sort();
		expect(named("OLD")).toEqual(expected);
		expect(named("NEW")).toEqual(expected);
	});

	it("every scalar column of the schema is in exactly one of the two lists, and no list names a column that is gone", () => {
		expect(columns.length).toBeGreaterThan(25);
		const versioned = new Set<string>(ENVELOPE_VERSION_COLUMNS);
		const skipped = new Set<string>(Object.keys(ENVELOPE_VERSION_SKIPPED));
		for (const column of columns)
			expect(
				[versioned, skipped].filter((l) => l.has(column)).length,
				column,
			).toBe(1);
		for (const listed of [...versioned, ...skipped])
			expect(columns, listed).toContain(listed);
		for (const [column, reason] of Object.entries(ENVELOPE_VERSION_SKIPPED))
			expect(reason.length, column).toBeGreaterThan(10);
	});

	it("the table has one trigger of the function: BEFORE UPDATE on each row, not UPDATE OF", async () => {
		const BEFORE_ROW_UPDATE = 1 | 2 | 16;
		const rows = await adminDb.$queryRaw<
			{ table: string; type: number; cols: number }[]
		>`
			SELECT c.relname AS "table", t.tgtype::int AS "type",
			       cardinality(t.tgattr::int2[])::int AS "cols"
			FROM pg_trigger t
			JOIN pg_class c ON c.oid = t.tgrelid
			JOIN pg_proc p ON p.oid = t.tgfoid
			WHERE p.proname = ${FN} AND NOT t.tgisinternal`;
		expect(rows).toEqual([
			{ table: "envelope", type: BEFORE_ROW_UPDATE, cols: 0 },
		]);
	});

	it("the function runs as its caller and the app role has no EXECUTE on it", async () => {
		const [fn] = await adminDb.$queryRaw<
			{ definer: boolean; app: boolean; pub: boolean }[]
		>`
			SELECT p.prosecdef AS definer,
			       has_function_privilege('retrospend_app', p.oid, 'EXECUTE') AS app,
			       (p.proacl IS NULL OR EXISTS (
			         SELECT 1 FROM aclexplode(p.proacl) a
			         WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE')) AS pub
			FROM pg_proc p WHERE p.proname = ${FN}`;
		expect(fn).toEqual({ definer: false, app: false, pub: false });
	});
});

describe("what the trigger does to each column", () => {
	let userId = "";
	let bookId = "";
	let otherGroup = "";
	let template = "";
	let debt = "";
	let wealth = "";
	let sweepTo = "";
	let sweepFrom = "";
	let seq = 0;

	beforeAll(async () => {
		const s = await seedUser();
		await forUser(s.user.id).apply(setupEnvelopeBook, {
			...setupInput(s),
			timeZone: "UTC",
		});
		userId = s.user.id;
		const b = await adminDb.budgetBook.findFirstOrThrow({
			where: { createdById: userId },
			include: { groups: true, envelopes: true },
		});
		bookId = b.id;
		otherGroup = b.groups.find((g) => g.name === "Bills")?.id as string;
		sweepTo = b.envelopes.find((e) => e.name === "Spending")?.id as string;
		sweepFrom = b.envelopes.find((e) => e.name === "Rent")?.id as string;
		template = (
			await fixtureDb.recurringTemplate.create({
				data: {
					userId,
					name: "Rent",
					amount: "500",
					currency: "USD",
					frequency: "MONTHLY",
					nextDueDate: new Date("2026-12-20T15:00:00Z"),
					autoPay: false,
				},
			})
		).id;
		const account = (type: "CASH" | "LIABILITY_LOAN") =>
			fixtureDb.assetAccount
				.create({
					data: {
						userId,
						name: type,
						type,
						currency: "USD",
						balance: new Prisma.Decimal("10"),
					},
				})
				.then((a) => a.id);
		debt = await account("LIABILITY_LOAN");
		wealth = await account("CASH");
	});

	/** A fresh envelope: Monthly, refill, carry, in the Spending group, nothing else set. */
	const made = async (
		data: Partial<Prisma.EnvelopeUncheckedCreateInput> = {},
	) => {
		const spending = (
			await adminDb.budgetBook.findUniqueOrThrow({
				where: { id: bookId },
				include: { groups: true },
			})
		).groups.find((g) => g.name === "Spending")?.id as string;
		const row = await fixtureDb.envelope.create({
			data: {
				bookId,
				groupId: spending,
				name: `Probe ${seq++}`,
				sortOrder: 10 + seq,
				leftoverRule: "CARRY",
				...data,
			},
		});
		return row.id;
	};
	const versionOf = async (id: string) =>
		(await adminDb.envelope.findUniqueOrThrow({ where: { id } })).version;

	/** A different value for each column, so a column added to a list needs a probe here. */
	const changes = (): Record<
		| EnvelopeVersionColumn
		| Exclude<EnvelopeVersionSkipped, "id" | "bookId" | "version">,
		Prisma.EnvelopeUncheckedUpdateInput
	> => ({
		groupId: { groupId: otherGroup },
		icon: { icon: "house" },
		color: { color: "rose" },
		kind: { kind: "BILL" },
		sortOrder: { sortOrder: 99 },
		targetAmount: { targetAmount: new Prisma.Decimal("12.5") },
		targetMode: { targetMode: "SET_ASIDE" },
		targetCadence: { targetCadence: "WEEK" },
		targetMonthlyAmount: { targetMonthlyAmount: new Prisma.Decimal("3") },
		targetCurrency: { targetCurrency: "USD" },
		targetDueDate: { targetDueDate: new Date("2026-12-20T00:00:00Z") },
		targetRepeat: { targetRepeat: "MONTHLY" },
		targetStartMonth: { targetStartMonth: 202612 },
		targetTemplateId: { targetTemplateId: template },
		targetLiabilityId: { targetLiabilityId: debt },
		leftoverRule: { leftoverRule: "RETURN" },
		leftoverSweepToId: { leftoverSweepToId: sweepTo },
		wealthAccountId: { wealthAccountId: wealth },
		wealthDedicated: { wealthDedicated: true },
		archivedAt: { archivedAt: new Date("2026-11-01T00:00:00Z") },
		name: { name: "Renamed" },
		limitUndo: { limitUndo: { was: 1 } },
		createdAt: { createdAt: new Date("2020-01-01T00:00:00Z") },
		updatedAt: { updatedAt: new Date("2030-01-01T00:00:00Z") },
	});

	/** A sweep target only exists under the Sweep rule (envelope_sweep_check), so that probe starts from one. */
	const initial = (
		column: string,
	): Partial<Prisma.EnvelopeUncheckedCreateInput> =>
		column === "leftoverSweepToId"
			? { leftoverRule: "SWEEP", leftoverSweepToId: sweepFrom }
			: {};

	it("every column of both lists has a probe", () => {
		const wanted = [
			...ENVELOPE_VERSION_COLUMNS,
			...Object.keys(ENVELOPE_VERSION_SKIPPED).filter(
				(c) => !["id", "bookId", "version"].includes(c),
			),
		];
		expect(Object.keys(changes()).sort()).toEqual(wanted.sort());
	});

	for (const column of ENVELOPE_VERSION_COLUMNS) {
		it(`a changed ${column} moves the version by 1, and the same value again does not`, async () => {
			const id = await made(initial(column));
			await fixtureDb.envelope.update({
				where: { id },
				data: changes()[column],
			});
			expect(await versionOf(id)).toBe(1);
			await fixtureDb.envelope.update({
				where: { id },
				data: changes()[column],
			});
			expect(await versionOf(id)).toBe(1);
		});
	}

	for (const column of Object.keys(ENVELOPE_VERSION_SKIPPED).filter(
		(c) => !["id", "bookId", "version"].includes(c),
	)) {
		it(`a changed ${column} leaves the version alone`, async () => {
			const id = await made();
			await fixtureDb.envelope.update({
				where: { id },
				data: changes()[column as keyof ReturnType<typeof changes>],
			});
			expect(await versionOf(id)).toBe(0);
		});
	}

	it("a reseal-shaped write, the stored name rewritten and no new text, leaves the version", async () => {
		const id = await made();
		// Rolled back: the sealed sweep allows no plaintext left behind.
		await inRolledBackTransaction(async (client) => {
			await client.query(
				`UPDATE "envelope" SET "name" = 'Other bytes' WHERE "id" = $1`,
				[id],
			);
			await client.query(
				`UPDATE "envelope" SET "name" = 'Sealed bytes' WHERE "id" = $1`,
				[id],
			);
			const { rows } = await client.query(
				`SELECT "version" FROM "envelope" WHERE "id" = $1`,
				[id],
			);
			expect(rows[0].version).toBe(0);
		});
	});

	it("a null that becomes a value, and a value that becomes null, are each a change", async () => {
		const id = await made();
		// A row comparison with <> would answer null here and miss both.
		await fixtureDb.envelope.update({ where: { id }, data: { icon: "house" } });
		expect(await versionOf(id)).toBe(1);
		await fixtureDb.envelope.update({ where: { id }, data: { icon: null } });
		expect(await versionOf(id)).toBe(2);
		await fixtureDb.envelope.update({ where: { id }, data: { groupId: null } });
		expect(await versionOf(id)).toBe(3);
	});

	it("a null that stays null and values written back are not a change", async () => {
		const id = await made();
		await fixtureDb.envelope.update({
			where: { id },
			data: { icon: null, color: null, leftoverRule: "CARRY", kind: "MONTHLY" },
		});
		expect(await versionOf(id)).toBe(0);
	});

	it("several changed columns in one statement are one bump", async () => {
		const id = await made();
		await fixtureDb.envelope.update({
			where: { id },
			data: { icon: "house", kind: "BILL", sortOrder: 99, groupId: null },
		});
		expect(await versionOf(id)).toBe(1);
	});

	it("a write that moves the version itself by 1 and changes a column is one bump, not two", async () => {
		const id = await made();
		await adminDb.$executeRaw`
			UPDATE "envelope" SET "version" = "version" + 1, "icon" = 'house' WHERE "id" = ${id}`;
		expect(await versionOf(id)).toBe(1);
	});

	it("a write that moves the version above OLD + 1 keeps its value, with or without a changed column", async () => {
		const id = await made();
		await adminDb.$executeRaw`
			UPDATE "envelope" SET "version" = 5, "icon" = 'house' WHERE "id" = ${id}`;
		expect(await versionOf(id)).toBe(5);
		await adminDb.$executeRaw`UPDATE "envelope" SET "version" = 9 WHERE "id" = ${id}`;
		expect(await versionOf(id)).toBe(9);
	});

	it("a write that lowers the version is refused, whatever else it changes, and nothing is written", async () => {
		const id = await made({ version: 5 });
		await expect(
			adminDb.$executeRaw`UPDATE "envelope" SET "version" = 4 WHERE "id" = ${id}`,
		).rejects.toThrow(/cannot go down/);
		await expect(
			adminDb.$executeRaw`
				UPDATE "envelope" SET "version" = 0, "icon" = 'house' WHERE "id" = ${id}`,
		).rejects.toThrow(/cannot go down/);
		await expect(
			adminDb.$executeRaw`UPDATE "envelope" SET "version" = -1 WHERE "id" = ${id}`,
		).rejects.toThrow(/cannot go down/);
		const row = await adminDb.envelope.findUniqueOrThrow({ where: { id } });
		expect({ version: row.version, icon: row.icon }).toEqual({
			version: 5,
			icon: null,
		});
	});

	it("a write that keeps the version where it is, with nothing else changed, is allowed", async () => {
		const id = await made({ version: 5 });
		await adminDb.$executeRaw`UPDATE "envelope" SET "version" = 5 WHERE "id" = ${id}`;
		expect(await versionOf(id)).toBe(5);
	});

	it("an insert keeps the version it is given, and the next change is the one after", async () => {
		const id = await made({ version: 7 });
		expect(await versionOf(id)).toBe(7);
		await fixtureDb.envelope.update({ where: { id }, data: { icon: "house" } });
		expect(await versionOf(id)).toBe(8);
	});

	it("a change made as retrospend_app, which has no EXECUTE on the function, still moves it", async () => {
		const id = await made();
		const asApp = createUserScopedDb(userId);
		await asApp.envelope.update({ where: { id }, data: { icon: "house" } });
		expect(await versionOf(id)).toBe(1);
		await asApp.envelope.update({
			where: { id },
			data: { wealthDedicated: true },
		});
		expect(await versionOf(id)).toBe(2);
	});

	it("a foreign key that clears a column when another row goes moves the version: a group, a recurring expense, a debt and a Wealth account", async () => {
		const group = (
			await adminDb.envelopeGroup.create({
				data: { bookId, name: "Temp", sortOrder: 50 },
			})
		).id;
		const tpl = (
			await fixtureDb.recurringTemplate.create({
				data: {
					userId,
					name: "Temp bill",
					amount: "5",
					currency: "USD",
					frequency: "MONTHLY",
					nextDueDate: new Date("2026-12-20T15:00:00Z"),
					autoPay: false,
				},
			})
		).id;
		const loan = await fixtureDb.assetAccount.create({
			data: {
				userId,
				name: "Loan",
				type: "LIABILITY_LOAN",
				currency: "USD",
				balance: new Prisma.Decimal("10"),
			},
		});
		const cash = await fixtureDb.assetAccount.create({
			data: {
				userId,
				name: "Cash",
				type: "CASH",
				currency: "USD",
				balance: new Prisma.Decimal("10"),
			},
		});
		const byGroup = await made({ groupId: group });
		const byTemplate = await made({ targetTemplateId: tpl });
		const byDebt = await made({ targetLiabilityId: loan.id });
		const byWealth = await made({ wealthAccountId: cash.id });
		const all = [byGroup, byTemplate, byDebt, byWealth];
		for (const id of all) expect(await versionOf(id)).toBe(0);
		await adminDb.envelopeGroup.delete({ where: { id: group } });
		await adminDb.recurringTemplate.delete({ where: { id: tpl } });
		await adminDb.assetAccount.delete({ where: { id: loan.id } });
		await adminDb.assetAccount.delete({ where: { id: cash.id } });
		// Each clear is one change of one column, so one step each.
		for (const id of all) expect(await versionOf(id), id).toBe(1);
		expect(
			(await adminDb.envelope.findUniqueOrThrow({ where: { id: byGroup } }))
				.groupId,
		).toBeNull();
	});
});

describe("the rollback snippet", () => {
	const count = async (client: import("pg").Client, name = NAME) => {
		const one = async (sql: string) =>
			(await client.query(sql)).rows[0].n as number;
		return {
			trigger: await one(`
				SELECT count(*)::int AS n FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
				WHERE p.proname = '${FN}' AND NOT t.tgisinternal`),
			functions: await one(`
				SELECT count(*)::int AS n FROM pg_proc
				WHERE pronamespace = 'public'::regnamespace AND proname = '${FN}'`),
			column: await one(`
				SELECT count(*)::int AS n FROM information_schema.columns
				WHERE table_schema = 'public' AND table_name = 'envelope' AND column_name = 'version'`),
			record: await one(`
				SELECT count(*)::int AS n FROM _prisma_migrations WHERE migration_name = '${name}'`),
		};
	};

	it("takes the trigger, the function and the column away, twice, and the migration brings them back, twice", async () => {
		const snippet = read(`prisma/rollback/${NAME}.sql`);
		const migration = read(`prisma/migrations/${NAME}/migration.sql`);
		const s = await seedUser();
		await forUser(s.user.id).apply(setupEnvelopeBook, {
			...setupInput(s),
			timeZone: "UTC",
		});
		const envelopeId = (
			await adminDb.envelope.findFirstOrThrow({
				where: { book: { createdById: s.user.id } },
			})
		).id;
		await inRolledBackTransaction(async (client) => {
			expect(await count(client)).toEqual({
				trigger: 1,
				functions: 1,
				column: 1,
				record: 1,
			});
			await client.query(snippet);
			await client.query(snippet);
			// Without the record the next start applies the migration again.
			expect(await count(client)).toEqual({
				trigger: 0,
				functions: 0,
				column: 0,
				record: 0,
			});
			await client.query(migration);
			await client.query(migration);
			expect(await count(client)).toEqual({
				trigger: 1,
				functions: 1,
				column: 1,
				record: 0,
			});
			// The migrated-forward trigger works: a changed icon is a new version, from 0.
			await client.query(
				`UPDATE "envelope" SET "icon" = 'house' WHERE "id" = $1`,
				[envelopeId],
			);
			expect(
				(
					await client.query(
						`SELECT "version" FROM "envelope" WHERE "id" = $1`,
						[envelopeId],
					)
				).rows[0].version,
			).toBe(1);
		});
	}, 120_000);

	it("keeps the rows of the table and the other version triggers' objects", async () => {
		const snippet = read(`prisma/rollback/${NAME}.sql`);
		const s = await seedUser();
		await forUser(s.user.id).apply(setupEnvelopeBook, {
			...setupInput(s),
			timeZone: "UTC",
		});
		const rows = await adminDb.envelope.findMany({
			where: { book: { createdById: s.user.id } },
			select: { id: true, kind: true },
		});
		await inRolledBackTransaction(async (client) => {
			await client.query(snippet);
			const kept = (
				await client.query(
					`SELECT "id", "kind"::text AS kind FROM "envelope" WHERE "id" = ANY($1)`,
					[rows.map((r) => r.id)],
				)
			).rows;
			expect(kept.sort((a, b) => a.id.localeCompare(b.id))).toEqual(
				rows.sort((a, b) => a.id.localeCompare(b.id)),
			);
			for (const [proc, migration] of [
				["stamp_moves", OTHERS[0]],
				["asset_account_version_moves", OTHERS[1]],
				["category_version_moves", OTHERS[2]],
			] as const) {
				expect(
					(
						await client.query(
							`SELECT count(*)::int AS n FROM pg_proc WHERE proname = '${proc}'`,
						)
					).rows[0].n,
					proc,
				).toBe(1);
				expect(
					(
						await client.query(
							`SELECT count(*)::int AS n FROM _prisma_migrations WHERE migration_name = '${migration}'`,
						)
					).rows[0].n,
					migration,
				).toBe(1);
			}
		});
	}, 120_000);

	it("the other version rollbacks leave this migration's objects alone", async () => {
		await inRolledBackTransaction(async (client) => {
			for (const name of OTHERS) {
				const snippet = read(`prisma/rollback/${name}.sql`);
				await client.query(snippet);
				await client.query(snippet);
			}
			expect(await count(client)).toEqual({
				trigger: 1,
				functions: 1,
				column: 1,
				record: 1,
			});
		});
	}, 120_000);

	it("an update with the trigger gone stores no version, as the older image never wrote one", async () => {
		const snippet = read(`prisma/rollback/${NAME}.sql`);
		const s = await seedUser();
		await forUser(s.user.id).apply(setupEnvelopeBook, {
			...setupInput(s),
			timeZone: "UTC",
		});
		const row = await adminDb.envelope.findFirstOrThrow({
			where: { book: { createdById: s.user.id } },
		});
		await inRolledBackTransaction(async (client) => {
			await client.query(snippet);
			await client.query(
				`UPDATE "envelope" SET "icon" = 'house' WHERE "id" = $1`,
				[row.id],
			);
			const cols = (
				await client.query(`SELECT * FROM "envelope" WHERE "id" = $1`, [row.id])
			).rows[0];
			expect("version" in cols).toBe(false);
			expect(cols.icon).toBe("house");
		});
	}, 120_000);
});
