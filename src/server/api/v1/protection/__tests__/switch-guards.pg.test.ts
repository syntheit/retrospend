/**
 * The smaller guards of turning protection on and off: how often a right secret
 * may be used, what is decoded and what is deleted, what is read of the shared
 * history under the locks, and what a refusal says. The two big flows are in
 * turn-on.pg.test.ts and turn-off.pg.test.ts.
 */
import { randomUUID } from "node:crypto";
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import { Client } from "pg";
import sharp from "sharp";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	type Mock,
	vi,
} from "vitest";
import { createUserScopedDb } from "~/server/db";
import { userTransaction, withOwnerRole } from "~/server/db-tx";
import { processAccountIcon } from "~/server/image-processing";
import { updateEnvelopeMutation } from "~/server/services/envelope/crud.mutation";
import { forUser } from "~/server/services/preview";
import {
	clearAuditIds,
	findAuditEntries,
	takeAuditEntries,
} from "~/server/services/protection/audit-ids";
import {
	addKeys,
	cleanUpKeys,
	fullAccount,
} from "~/server/services/protection/switch-test-support";
import {
	dropParityRates,
	type RateSeed,
	seedParityRates,
} from "~/test/parity/rates";
import { fixtureNameIndex, sealedSuite } from "~/test/pg-harness";
import { endsWithProtectionOff } from "~/test/protected-accounts";
import { stayInWindow } from "~/test/rate-window";
import {
	adminDb,
	createTestUser,
	expectProblem,
	fixtureDb,
} from "../../core/__tests__/harness";
import {
	givePicture,
	padded,
	storedPicture,
	uploadExists,
} from "./switch-copies";
import {
	digest,
	exportAll,
	newPhone,
	type Phone,
	protect,
	stage,
	stagePage,
	turnOff,
	turnOn,
	upload,
} from "./switch-phone";
import { protectedSmall } from "./switch-small";

endsWithProtectionOff();

vi.setConfig({ testTimeout: 60_000 });

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));
vi.mock("~/env", async (importOriginal) => {
	const actual = await importOriginal<typeof import("~/env")>();
	return {
		...actual,
		env: new Proxy(actual.env, {
			get: (target, key) =>
				key === "ADVANCED_PROTECTION_ENABLED" ? true : Reflect.get(target, key),
		}),
	};
});
vi.mock("~/server/image-processing", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("~/server/image-processing")>();
	return { ...actual, processAccountIcon: vi.fn(actual.processAccountIcon) };
});

let rates: RateSeed;
beforeAll(async () => {
	rates = await seedParityRates(30);
}, 60_000);
afterAll(async () => {
	await dropParityRates(rates);
	await cleanUpKeys();
});

const WINDOW_MS = 15 * 60_000;
const WRONG = "A".repeat(43);

/** An account with nothing in it, its rows sealed and uploaded. */
async function empty() {
	const { user } = await createTestUser();
	await addKeys(user.id);
	const phone = await newPhone(user.id);
	const rows = await exportAll(phone);
	await upload(phone, rows);
	return { userId: user.id, phone, sealed: await digest(rows) };
}

/** Resolves once somebody waits for what this transaction holds. Not for any lock of the database: other test files run beside this one. */
async function lockWaited(holder: Client): Promise<void> {
	const { rows } = await holder.query("SELECT pg_backend_pid() AS pid");
	const pid = Number(rows[0]?.pid);
	await vi.waitFor(
		async () => {
			const [row] = await adminDb.$queryRaw<{ n: number }[]>`
				SELECT count(*)::int AS n FROM pg_stat_activity
				WHERE datname = current_database() AND ${pid} = ANY(pg_blocking_pids(pid))`;
			expect(row?.n).toBeGreaterThan(0);
		},
		{ timeout: 10_000 },
	);
}

const reasonOf = async (res: Response) =>
	((await res.json()) as { reason?: string }).reason;

describe("the tries of a right secret", () => {
	const stale = (phone: Phone, authKey?: string) =>
		turnOn(phone, WRONG, { keepTries: true, ...(authKey && { authKey }) });

	it("a right secret gets its try back, so stale commits never lock the person out", async () => {
		stayInWindow(WINDOW_MS);
		const s = await empty();
		for (let i = 0; i < 7; i++)
			await expectProblem(await stale(s.phone), 409, "protection_rows_changed");
		expect(
			await adminDb.apiRateLimit.findMany({
				where: { key: { startsWith: `pwchange:${s.userId}` } },
				select: { count: true },
			}),
		).toEqual([{ count: 0 }, { count: 0 }]);
		expect((await turnOn(s.phone, s.sealed, { keepTries: true })).status).toBe(
			200,
		);
	});

	it("gives back only its own try: wrong ones beside it stay counted", async () => {
		stayInWindow(WINDOW_MS);
		const s = await empty();
		for (let i = 0; i < 4; i++) {
			await expectProblem(await stale(s.phone, WRONG), 400, "wrong_password");
			await expectProblem(await stale(s.phone), 409, "protection_rows_changed");
		}
		await expectProblem(await stale(s.phone, WRONG), 400, "wrong_password");
		const spent = await stale(s.phone);
		expect(Number(spent.headers.get("retry-after"))).toBeGreaterThan(0);
		await expectProblem(spent, 429, "rate_limited");
	});

	it("stops at 20 commits of one account in 15 minutes, over all its sessions", async () => {
		stayInWindow(WINDOW_MS);
		const s = await empty();
		const other = { ...s.phone, headers: (await newPhone(s.userId)).headers };
		for (let i = 0; i < 20; i++)
			await expectProblem(
				await stale(i % 2 ? s.phone : other),
				409,
				"protection_rows_changed",
			);
		const over = await turnOn(s.phone, s.sealed, { keepTries: true });
		expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
		await expectProblem(over, 429, "rate_limited");
		// A guesser cannot use the person's commits up: only a right secret counts.
		const t = await empty();
		await stale(t.phone, WRONG);
		expect(
			await adminDb.apiRateLimit.count({
				where: { key: `protection-switch:${t.userId}` },
			}),
		).toBe(0);
	});
});

describe("a refusal", () => {
	it("says why with a stable reason, also where the code is the same", async () => {
		const s = await empty();
		expect(await reasonOf(await turnOn(s.phone, WRONG))).toBe("stale");
		expect(await reasonOf(await turnOff(s.phone, []))).toBe("wrong_state");
		const { user: other } = await createTestUser();
		const book = await adminDb.budgetBook.create({
			data: {
				currency: "ARS",
				startDate: new Date("2026-01-01T00:00:00Z"),
				startMonth: 202601,
				createdById: s.userId,
				members: { create: [{ userId: s.userId }, { userId: other.id }] },
			},
		});
		const shared = await turnOn(s.phone, s.sealed);
		expect([shared.status, await reasonOf(shared)]).toEqual([
			409,
			"shared_budget",
		]);
		await adminDb.budgetBook.delete({ where: { id: book.id } });
		expect((await turnOn(s.phone, s.sealed)).status).toBe(200);
		const again = await turnOn(s.phone, s.sealed);
		expect([again.status, await reasonOf(again)]).toEqual([409, "wrong_state"]);
		const p = await protectedSmall();
		await stage(p.phone, [p.of("User")]);
		expect(await reasonOf(await turnOff(p.phone, [p.of("User")]))).toBe(
			"nothing_staged",
		);
	});
});

describe("a row that names another person's row", () => {
	type Named = { table: string; id: string };
	const problemOf = async (res: Response) => {
		const { reason, rows } = (await res.json()) as {
			reason?: string;
			rows?: Named[];
		};
		return { status: res.status, reason, rows };
	};

	async function bobsCategory() {
		const { user: bob } = await createTestUser();
		return fixtureDb.category.create({
			data: { userId: bob.id, name: "Bob's", color: "blue" },
			select: { id: true, name: true },
		});
	}
	/** An own expense filed under someone else's category, as an old debt payment could leave it. */
	const misfiled = (userId: string, categoryId: string) =>
		fixtureDb.expense.create({
			data: {
				userId,
				title: "Card interest",
				amount: "12.50",
				currency: "ARS",
				date: new Date("2026-10-01T12:00:00Z"),
				amountInUSD: "0.01",
				exchangeRate: "1250",
				pricingSource: "manual",
				categoryId,
			},
			select: { id: true },
		});
	async function tryOn(phone: Phone) {
		const rows = await exportAll(phone);
		await upload(phone, rows);
		return problemOf(await turnOn(phone, await digest(rows)));
	}

	it("is not deleted: turning on names the row, by a foreign key or by an id in JSON, and logs its table only", async () => {
		const bobs = await bobsCategory();
		const { user } = await createTestUser();
		await addKeys(user.id);
		const expense = await misfiled(user.id, bobs.id);
		const setting = await adminDb.userPageSetting.create({
			data: {
				userId: user.id,
				page: "ANALYTICS",
				settings: { categoryPreferences: { [bobs.id]: {} } },
			},
			select: { id: true },
		});
		const phone = await newPhone(user.id);
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});
		const refused = await tryOn(phone);
		const lines = logged.mock.calls.flat().map(String);
		logged.mockRestore();
		expect(refused).toMatchObject({ status: 400, reason: "rows_invalid" });
		expect(refused.rows).toHaveLength(2);
		expect(refused.rows).toEqual(
			expect.arrayContaining([
				{ table: "Expense", id: expense.id },
				{ table: "UserPageSetting", id: setting.id },
			]),
		);
		const line = lines.find((l) => l.includes("[protection]")) ?? "";
		expect(line).toContain("Expense");
		expect(line).toContain("UserPageSetting");
		for (const secret of [expense.id, setting.id, bobs.id, user.id, bobs.name])
			expect(lines.join()).not.toContain(secret);
		const { protectionState } = await adminDb.user.findUniqueOrThrow({
			where: { id: user.id },
			select: { protectionState: true },
		});
		expect(protectionState).toBe("OFF");
		// Filed again, the account goes on.
		await adminDb.expense.update({
			where: { id: expense.id },
			data: { categoryId: null },
			select: { id: true },
		});
		await adminDb.userPageSetting.delete({ where: { id: setting.id } });
		expect((await tryOn(phone)).status).toBe(200);
	});

	it("lets the person through once they took the link off: history that names it is no reason", async () => {
		const { ledger } = await fullAccount(31);
		const { userId, bookId, bobCategory, envelopeIds } = ledger;
		await addKeys(userId);
		const phone = await newPhone(userId);
		// Linked before the server asked whose category it is. A closed month and the
		// edit below then name it for good; no screen can change those.
		const link = await adminDb.envelopeCategory.create({
			data: {
				bookId,
				envelopeId: envelopeIds[1] as string,
				categoryId: bobCategory,
			},
			select: { id: true, envelopeId: true },
		});
		const close = await adminDb.monthClose.findFirstOrThrow({
			where: { bookId },
			select: { id: true, summary: true },
		});
		await adminDb.monthClose.update({
			where: { id: close.id },
			data: {
				summary: {
					...(close.summary as object),
					links: { [bobCategory]: link.envelopeId },
				},
			},
		});
		expect(await tryOn(phone)).toMatchObject({
			status: 400,
			rows: [{ table: "EnvelopeCategory", id: link.id }],
		});
		const own = await adminDb.envelopeCategory.findMany({
			where: { envelopeId: link.envelopeId, id: { not: link.id } },
			select: { categoryId: true },
		});
		const changeId = randomUUID();
		await forUser(userId).apply(updateEnvelopeMutation, {
			id: changeId,
			envelopeId: link.envelopeId,
			categoryIds: own.map((c) => c.categoryId),
		});
		const change = await adminDb.envelopeChange.findUniqueOrThrow({
			where: { id: changeId },
			select: { before: true },
		});
		expect(JSON.stringify(change.before)).toContain(bobCategory);
		expect(await tryOn(phone)).toMatchObject({ status: 200 });
	});

	it("names 20 at most", async () => {
		const bobs = await bobsCategory();
		const { user } = await createTestUser();
		await addKeys(user.id);
		const made = new Set<string>();
		for (let i = 0; i < 21; i++)
			made.add((await misfiled(user.id, bobs.id)).id);
		const { rows = [] } = await tryOn(await newPhone(user.id));
		expect(rows).toHaveLength(20);
		expect(new Set(rows.map((r) => r.id)).size).toBe(20);
		expect(rows.every((r) => made.has(r.id))).toBe(true);
	});

	it("is named at turning off as well", async () => {
		const bobs = await bobsCategory();
		const s = await protectedSmall();
		const expense = s.of("Expense");
		const rows = s.rows.map((r) =>
			r === expense ? { ...r, row: { ...r.row, categoryId: bobs.id } } : r,
		);
		await stage(s.phone, rows);
		expect(await problemOf(await turnOff(s.phone, rows))).toEqual({
			status: 400,
			reason: "rows_invalid",
			rows: [{ table: "Expense", id: expense.row.id }],
		});
	});
});

describe("two old category names that differ by an edge space", () => {
	it("come back, one with the name index and one without, as the backfill leaves them", async () => {
		const { user } = await createTestUser();
		await addKeys(user.id);
		// Saved before names were trimmed, and passed over by the backfill since.
		const old = await fixtureDb.category.create({
			data: { userId: user.id, name: "Food ", color: "blue" },
		});
		await adminDb.category.update({
			where: { id: old.id },
			data: { nameIndex: null },
			select: { id: true },
		});
		await fixtureDb.category.create({
			data: {
				userId: user.id,
				name: "Food",
				color: "teal",
				nameIndex: await fixtureNameIndex(user.id, "Food"),
			},
		});
		const phone = await newPhone(user.id);
		const rows = await protect(phone);
		await stage(phone, rows);
		const res = await turnOff(phone, rows);
		expect(res.status, await res.text()).toBe(200);
		const stored = await createUserScopedDb(user.id).category.findMany({
			where: { userId: user.id },
			select: { name: true, nameIndex: true },
			orderBy: { id: "asc" },
		});
		expect(stored.map((c) => c.name).sort()).toEqual(["Food", "Food "]);
		// Without a key there is no index; with sealing on every name needs one, and
		// the two differ. In between (a key, no sealing) the second has none:
		// category-name-index.pg.test.ts.
		const indexes = stored.map((c) => c.nameIndex);
		expect(new Set(indexes).size).toBe(sealedSuite ? 2 : 1);
		expect(indexes.includes(null)).toBe(!sealedSuite);
	});
});

describe("pictures sent back", () => {
	const decoded = processAccountIcon as Mock<typeof processAccountIcon>;
	beforeEach(() => {
		decoded.mockClear();
	});

	const account = (userId: string, row: object) =>
		({
			table: "AssetAccount",
			row: {
				id: randomUUID(),
				userId,
				name: "Cash",
				type: "CASH",
				currency: "ARS",
				balance: "1",
				exchangeRate: null,
				exchangeRateType: null,
				isLiquid: false,
				interestRate: null,
				minimumPayment: null,
				dueDate: null,
				inBudget: null,
				countedUnits: "0",
				closedAt: null,
				iconKind: null,
				iconValue: null,
				version: 0,
				createdAt: "2026-01-01T00:00:00.000Z",
				updatedAt: "2026-01-01T00:00:00.000Z",
				...row,
			},
		}) as unknown as WireRecord;
	const pictureOf = (of: WireRecord, image: Buffer) =>
		({
			table: "AccountPicture",
			row: { accountId: of.row.id, image: image.toString("base64") },
		}) as unknown as WireRecord;

	it("are matched to the accounts that show one before any is decoded", async () => {
		const s = await protectedSmall();
		const shows = account(s.userId, { iconKind: "IMAGE" });
		const plain = account(s.userId, {});
		const image = await storedPicture();
		const rows = [
			...s.rows,
			shows,
			plain,
			pictureOf(shows, image),
			// Nobody asked for this one.
			pictureOf(plain, image),
		];
		await stage(s.phone, rows);
		const res = await turnOff(s.phone, rows);
		expect([res.status, await reasonOf(res)]).toEqual([400, "rows_invalid"]);
		expect(decoded).not.toHaveBeenCalled();
	});

	it("are refused before they are kept when larger than an upload may be, or not as the server stores one", async () => {
		const s = await protectedSmall();
		const shows = account(s.userId, { iconKind: "IMAGE" });
		const large = pictureOf(
			shows,
			padded(await storedPicture(), 5 * 1024 * 1024),
		);
		const res = await stagePage(s.phone, [large]);
		expect([res.status, await reasonOf(res)]).toEqual([400, "rows_invalid"]);
		const bomb = await sharp({
			create: { width: 9000, height: 9000, channels: 3, background: "#123456" },
		})
			.png({ compressionLevel: 9 })
			.toBuffer();
		expect(bomb.length).toBeLessThan(1024 * 1024);
		const refused = await stagePage(s.phone, [pictureOf(shows, bomb)]);
		expect([refused.status, await reasonOf(refused)]).toEqual([
			400,
			"rows_invalid",
		]);
		expect(decoded).not.toHaveBeenCalled();
	});

	it("turning on deletes no picture of another account that a row names", async () => {
		const accountOf = async (userId: string) =>
			(
				await fixtureDb.assetAccount.create({
					data: {
						userId,
						name: "Cash",
						type: "CASH",
						currency: "ARS",
						balance: 1,
					},
					select: { id: true },
				})
			).id;
		const { user: bob } = await createTestUser();
		const bobs = await givePicture(bob.id, await accountOf(bob.id));
		const { user } = await createTestUser();
		await addKeys(user.id);
		await adminDb.assetAccount.update({
			where: { id: await accountOf(user.id) },
			data: { iconKind: "IMAGE", iconValue: bobs },
			select: { id: true },
		});
		await protect(await newPhone(user.id));
		expect(await uploadExists(bobs)).toBe(true);
		expect(await adminDb.pendingFile.count({ where: { path: bobs } })).toBe(0);
	});
});

describe("what moves between the check of the staged rows and the commit", () => {
	/** Turns off while another transaction holds the commit at its first lock; `change` runs meanwhile. */
	async function heldTurnOff(
		s: { userId: string; phone: Phone },
		rows: readonly WireRecord[],
		change: () => Promise<unknown>,
	) {
		const holder = new Client({ connectionString: process.env.DATABASE_URL });
		await holder.connect();
		try {
			await holder.query("BEGIN");
			await holder.query(`SELECT 1 FROM "user" WHERE "id" = $1 FOR SHARE`, [
				s.userId,
			]);
			const answer = turnOff(s.phone, rows);
			await lockWaited(holder);
			await change();
			await holder.query("COMMIT");
			return await answer;
		} finally {
			await holder.end();
		}
	}

	it("is refused: a row staged again, one more, or one gone", async () => {
		const s = await protectedSmall();
		const where = { userId: s.userId };
		const changes = {
			// Sending a row again replaces it by one with a new id.
			again: () => adminDb.$executeRaw`
				UPDATE "protection_restore_row" SET "id" = ${randomUUID()}
				WHERE "id" = (SELECT min("id") FROM "protection_restore_row" WHERE "userId" = ${s.userId})`,
			more: () => adminDb.$executeRaw`
				INSERT INTO "protection_restore_row" ("id", "userId", "recordKey", "rowText", "expiresAt")
				SELECT ${randomUUID()}, "userId", 'another', "rowText", "expiresAt"
				FROM "protection_restore_row" WHERE "userId" = ${s.userId} LIMIT 1`,
			gone: () => adminDb.protectionRestoreRow.deleteMany({ where }),
		};
		for (const [what, change] of Object.entries(changes)) {
			await adminDb.protectionRestoreRow.deleteMany({ where });
			await stage(s.phone, s.rows);
			const res = await heldTurnOff(s, s.rows, change);
			expect([what, res.status, await reasonOf(res)]).toEqual([
				what,
				409,
				"stale",
			]);
		}
		expect(await adminDb.expense.count({ where })).toBe(0);
	});

	it("is refused as stale, not as a bad row, when a favorite's public rate went", async () => {
		const { user } = await createTestUser();
		await addKeys(user.id);
		const rate = await adminDb.exchangeRate.create({
			data: {
				date: new Date("2020-01-01"),
				currency: "QQC",
				rate: 2,
				type: randomUUID().slice(0, 30),
			},
		});
		await adminDb.exchangeRateFavorite.create({
			data: { userId: user.id, exchangeRateId: rate.id, order: 1 },
		});
		const phone = await newPhone(user.id);
		const rows = await protect(phone);
		await stage(phone, rows);
		const s = { userId: user.id, phone };
		const res = await heldTurnOff(s, rows, () =>
			adminDb.exchangeRate.delete({ where: { id: rate.id } }),
		);
		expect([res.status, await reasonOf(res)]).toEqual([409, "stale"]);
		// Sent again it goes through, without the favorite.
		expect((await turnOff(phone, rows)).status).toBe(200);
	});
});

describe("the shared history", () => {
	const entry = (actorId: string, categoryId: string) => ({
		actorType: "user" as const,
		actorId,
		action: "EDITED" as const,
		targetType: "SHARED_TRANSACTION" as const,
		targetId: randomUUID(),
		changes: { categoryId, currency: "ARS" },
	});

	async function withCategory() {
		const { user } = await createTestUser();
		await addKeys(user.id);
		const category = await fixtureDb.category.create({
			data: { userId: user.id, name: "Food", color: "teal" },
		});
		const phone = await newPhone(user.id);
		const rows = await exportAll(phone);
		await upload(phone, rows);
		return {
			userId: user.id,
			categoryId: category.id,
			phone,
			sealed: await digest(rows),
		};
	}

	it("loses an id also from an entry somebody commits after it was searched", async () => {
		const s = await withCategory();
		const { user: bob } = await createTestUser();
		const id = randomUUID();
		const writer = new Client({ connectionString: process.env.DATABASE_URL });
		await writer.connect();
		try {
			// The search cannot see it, and the commit waits for this transaction.
			await writer.query("BEGIN");
			const e = entry(bob.id, s.categoryId);
			await writer.query(
				`INSERT INTO "audit_log_entry" ("id", "actorType", "actorId", "action", "targetType", "targetId", "changes")
				 VALUES ($1, 'user', $2, 'EDITED', 'SHARED_TRANSACTION', $3, $4)`,
				[id, bob.id, e.targetId, JSON.stringify(e.changes)],
			);
			await writer.query(`SELECT 1 FROM "user" WHERE "id" = $1 FOR SHARE`, [
				s.userId,
			]);
			const answer = turnOn(s.phone, s.sealed);
			await lockWaited(writer);
			await writer.query("COMMIT");
			expect((await answer).status).toBe(200);
		} finally {
			await writer.end();
		}
		expect(
			(await adminDb.auditLogEntry.findUniqueOrThrow({ where: { id } }))
				.changes,
		).toEqual({ currency: "ARS" });
	});

	it("is read through its indexes under the locks, whatever its size", async () => {
		const s = await withCategory();
		const timestamp = new Date("2026-01-01T00:00:00Z");
		await adminDb.auditLogEntry.createMany({
			data: Array.from({ length: 5_000 }, () => ({
				...entry("a stranger", randomUUID()),
				timestamp,
			})),
		});
		const { id } = await adminDb.auditLogEntry.create({
			data: { ...entry("a stranger", s.categoryId), timestamp },
			select: { id: true },
		});
		await adminDb.$executeRaw`ANALYZE "audit_log_entry"`;
		const search = await findAuditEntries(s.userId);
		expect(search.entries).toEqual([id]);
		const read = await userTransaction(adminDb, s.userId, (tx) =>
			withOwnerRole(tx, async () => {
				const counted = async () => {
					const [row] = await tx.$queryRaw<{ n: number }[]>`
						SELECT (seq_tup_read + coalesce(idx_tup_fetch, 0))::int AS n
						FROM pg_stat_xact_user_tables WHERE relname = 'audit_log_entry'`;
					return row?.n ?? 0;
				};
				const before = await counted();
				const owner = { userId: s.userId, books: [] };
				await clearAuditIds(
					tx,
					owner,
					await takeAuditEntries(tx, owner, search),
				);
				return (await counted()) - before;
			}),
		);
		expect(read).toBeGreaterThan(0);
		expect(read).toBeLessThan(500);
		expect(
			(await adminDb.auditLogEntry.findUniqueOrThrow({ where: { id } }))
				.changes,
		).toEqual({ currency: "ARS" });
	});
});
