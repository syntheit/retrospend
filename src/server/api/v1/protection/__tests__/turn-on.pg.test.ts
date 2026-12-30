/**
 * POST /me/protection/on, end to end: a phone exports a full account (a row in
 * every sealed table), seals it, uploads it, reads it back and turns
 * protection on. What must be empty afterwards is walked from the inventory and
 * counted in the database.
 *
 * It also refuses without a recovery key on the server; that the person kept
 * the key is the phone's to confirm (P36). P38: refuses when anything changed or a
 * write is in flight. P40: no plain row and no copy is left. P25: a write that
 * waited out the commit is refused.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { contract } from "@retrospend/api-contract";
import {
	SEALED_COLUMNS,
	SEALED_COLUMNS_MODELS,
	SEALED_MODELS,
	SEALED_TABLES,
	type SealedTable,
} from "@retrospend/api-contract/protection-inventory";
import { DROPPED_TABLES } from "@retrospend/api-contract/protection-inventory-plain";
import { Client } from "pg";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { env } from "~/env";
import { sweepSupportData } from "~/server/services/api-v1/retention-sweep";
import {
	addKeys,
	cleanUpKeys,
	type FullAccount,
	fullAccount,
} from "~/server/services/protection/switch-test-support";
import { uploadFile } from "~/server/storage";
import {
	dropParityRates,
	type RateSeed,
	seedParityRates,
} from "~/test/parity/rates";
import { endsWithProtectionOff } from "~/test/protected-accounts";
import { ImportJobStatus } from "~prisma";
import {
	adminDb,
	apiKeyFor,
	asMobile,
	call,
	createTestUser,
	expectBody,
	expectProblem,
	fixtureDb,
} from "../../core/__tests__/harness";
import {
	type Copies,
	givePicture,
	seedCopies,
	uploadExists,
} from "./switch-copies";
import {
	digest,
	exportAll,
	newPhone,
	openVault,
	type Phone,
	protect,
	stage,
	turnOff,
	turnOn,
	upload,
} from "./switch-phone";

endsWithProtectionOff();

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));
const flag = vi.hoisted(() => ({ on: true }));
vi.mock("~/env", async (importOriginal) => {
	const actual = await importOriginal<typeof import("~/env")>();
	return {
		...actual,
		env: new Proxy(actual.env, {
			get: (target, key) =>
				key === "ADVANCED_PROTECTION_ENABLED"
					? flag.on
					: Reflect.get(target, key),
		}),
	};
});

const table = (name: string) => `"${name}"`;
const stateOf = async (userId: string) =>
	(
		await adminDb.user.findUniqueOrThrow({
			where: { id: userId },
			select: { protectionState: true },
		})
	).protectionState;

/** Rows of each sealed table that name the user, straight from the database. */
async function plainRows(userId: string, bookIds: readonly string[]) {
	const out: Record<string, number> = {};
	for (const model of SEALED_MODELS) {
		const spec: SealedTable = SEALED_TABLES[model];
		const where = {
			user: `"userId" = $1${spec.plainRows ? ` AND "${spec.plainRows.column}"::text <> '${spec.plainRows.value}'` : ""} AND $2::text[] IS NOT NULL`,
			creator: `"createdById" = $1 OR "id" = ANY($2::text[])`,
			book: `"bookId" = ANY($2::text[]) OR ($1::text IS NULL)`,
		}[spec.owner];
		const [row] = await adminDb.$queryRawUnsafe<{ n: number }[]>(
			`SELECT count(*)::int AS n FROM ${table(spec.table)} WHERE ${where}`,
			userId,
			[...bookIds],
		);
		out[model] = row?.n ?? -1;
	}
	return out;
}

let rates: RateSeed;
beforeAll(async () => {
	rates = await seedParityRates(30);
}, 60_000);
afterAll(async () => {
	await dropParityRates(rates);
	await cleanUpKeys();
});

describe("turning protection on for a full account", () => {
	let account: FullAccount;
	let copies: Copies;
	let phone: Phone;
	let before: Record<string, number>;
	let bobBefore: unknown;
	let answer: { state: string; signedOut: number };
	const key = randomUUID();

	const bobsView = async () => ({
		shared: await fixtureDb.sharedTransaction.findMany({
			where: {
				splitParticipants: { some: { participantId: account.ledger.bobId } },
			},
			omit: { categoryId: true },
			orderBy: { id: "asc" },
		}),
		shares: await adminDb.splitParticipant.findMany({
			where: { participantId: account.ledger.bobId },
			orderBy: { id: "asc" },
		}),
		membership: await adminDb.projectParticipant.findUnique({
			where: { id: account.links.bobMembershipId },
		}),
		payments: await fixtureDb.settlement.findMany({
			where: { fromParticipantId: account.ledger.bobId },
			omit: { forgiveEnvelopeId: true },
		}),
	});

	beforeAll(async () => {
		account = await fullAccount();
		const { userId, accountIds, bookId } = account.ledger;
		copies = await seedCopies(userId, accountIds[2] as string);
		await adminDb.notification.deleteMany({ where: { userId } });
		await adminDb.notification.createMany({
			data: (["EXPENSE_SPLIT", "RECURRING_DUE"] as const).flatMap((type) =>
				[userId, account.ledger.bobId].map((of) => ({
					userId: of,
					type,
					title: "Rent",
					body: "",
				})),
			),
		});
		await addKeys(userId);
		phone = await newPhone(userId);
		await asMobile(userId);
		before = await plainRows(userId, [bookId]);
		bobBefore = await bobsView();
		await upload(phone, await exportAll(phone));
		const rows = await openVault(phone);
		answer = await expectBody(
			await turnOn(phone, await digest(rows), { key }),
			contract.protection.turnOn,
		);
	}, 180_000);

	it("P40: had a row in every sealed table and has none after", async () => {
		const { userId, bookId } = account.ledger;
		expect(await stateOf(userId)).toBe("ON");
		for (const model of SEALED_MODELS)
			expect(before[model], `${model} before`).toBeGreaterThan(0);
		expect(await plainRows(userId, [bookId])).toEqual(
			Object.fromEntries(SEALED_MODELS.map((m) => [m, 0])),
		);
	});

	it("P40: holds the cleared value in every sealed column of a row that stays", async () => {
		const { userId } = account.ledger;
		const ids = {
			User: userId,
			SharedTransaction: account.links.sharedId,
			SplitParticipant: account.links.shareId,
			ProjectParticipant: account.links.membershipId,
			Settlement: account.links.forgivenId,
		};
		for (const model of SEALED_COLUMNS_MODELS) {
			const { table: name, cleared } = SEALED_COLUMNS[model];
			const [row] = await adminDb.$queryRawUnsafe<Record<string, unknown>[]>(
				`SELECT ${Object.keys(cleared)
					.map((c) => `"${c}"`)
					.join(", ")} FROM ${table(name)} WHERE "id" = $1`,
				ids[model],
			);
			expect(row, model).toEqual(cleared);
		}
		// A choice with no envelope to find it by is cleared as well.
		expect(
			await adminDb.projectParticipant.findUnique({
				where: { id: account.links.outOfBudgetId },
				select: { budgetRouting: true, budgetEnvelopeId: true },
			}),
		).toEqual({ budgetRouting: "CATEGORY", budgetEnvelopeId: null });
	});

	it("P40: has no import, export, stored answer, personal event or delivery, and no file", async () => {
		const { userId } = account.ledger;
		const left: Record<string, unknown> = {};
		for (const [model, { table: name, columns }] of Object.entries(
			DROPPED_TABLES,
		)) {
			// The events have a test of their own below: some may stay.
			if (!columns.includes("userId") || model === "ApiEvent") continue;
			const [row] = await adminDb.$queryRawUnsafe<{ n: number }[]>(
				`SELECT count(*)::int AS n FROM ${table(name)} WHERE "userId" = $1`,
				userId,
			);
			left[model] = row?.n;
		}
		expect(left).toEqual({
			...Object.fromEntries(Object.keys(left).map((m) => [m, 0])),
			// This request's own key.
			IdempotencyKey: 1,
		});
		const events = await adminDb.apiEvent.findMany({
			where: { userId },
			select: { type: true },
		});
		expect([...new Set(events.map((e) => e.type))].sort()).toEqual([
			"shared_expense.updated",
			"token.created",
			"user.protection_on",
			"vault.changed",
		]);
		expect(
			await adminDb.budgetDirty.count({
				where: { bookId: account.ledger.bookId },
			}),
		).toBe(0);
		expect(await uploadExists(copies.iconPath)).toBe(false);
		expect(await uploadExists(copies.heldIconPath)).toBe(false);
		expect(await copies.exportExists()).toBe(false);
	});

	it("has no notice left that may name a recurring expense, and everyone's others", async () => {
		const { userId, bobId } = account.ledger;
		const typesOf = async (of: string) =>
			(
				await adminDb.notification.findMany({
					where: { userId: of, title: "Rent" },
					select: { type: true },
				})
			)
				.map(({ type }) => type)
				.sort();
		expect(await typesOf(userId)).toEqual(["EXPENSE_SPLIT"]);
		expect(await typesOf(bobId)).toEqual(["EXPENSE_SPLIT", "RECURRING_DUE"]);
	});

	it("keeps shared rows as the other person sees them, versions included", async () => {
		expect(await bobsView()).toEqual(bobBefore);
	});

	it("signs out every other session, writes an audit entry with ids only, and keeps this one", async () => {
		const { userId } = account.ledger;
		expect(answer).toEqual({ state: "ON", signedOut: 1 });
		expect(await adminDb.session.count({ where: { userId } })).toBe(1);
		const log = await adminDb.eventLog.findMany({
			where: { userId },
			select: { eventType: true, metadata: true },
		});
		expect(log).toEqual([
			{
				eventType: "SETTINGS_UPDATED",
				metadata: { reason: "protection_on" },
			},
		]);
		expect(
			(await call("/vault/changes", { headers: phone.headers })).status,
		).toBe(200);
		await expectProblem(
			await call("/me/protection/rows", { headers: phone.headers }),
			403,
			"protected_account",
		);
	});

	it("answers a retry of the same request again, and refuses a new one", async () => {
		const again = await turnOn(phone, "A".repeat(43), { key });
		expect(again.status).toBe(422);
		const rows = await openVault(phone);
		const replay = await turnOn(phone, await digest(rows), { key });
		expect(replay.headers.get("idempotent-replayed")).toBe("true");
		expect(await replay.json()).toEqual(answer);
		await expectProblem(
			await turnOn(phone, await digest(rows)),
			409,
			"conflict",
		);
	});

	it("refuses the account's API key on a personal route", async () => {
		const api = await apiKeyFor(account.ledger.userId, ["read"]);
		await expectProblem(
			await call("/accounts", { headers: { "x-api-key": api } }),
			403,
			"protected_account",
		);
	});
});

describe("P40: files", () => {
	it("P40: deletes a file later when it cannot be deleted right after the commit", async () => {
		const s = await small();
		const { id } = await fixtureDb.assetAccount.create({
			data: {
				userId: s.userId,
				name: "Cash",
				type: "CASH",
				currency: "ARS",
				balance: 1,
			},
			select: { id: true },
		});
		const copies = await seedCopies(s.userId, id);
		const rows = await exportAll(s.phone);
		await upload(s.phone, rows);
		// A folder in the file's place: the delete fails.
		const held = join(env.UPLOAD_DIR, copies.heldIconPath);
		await rm(held);
		await mkdir(held);
		expect((await turnOn(s.phone, await digest(rows))).status).toBe(200);
		const listed = () =>
			adminDb.pendingFile.count({ where: { path: copies.heldIconPath } });
		expect(await listed()).toBe(1);
		expect(
			await adminDb.pendingFile.count({ where: { path: copies.iconPath } }),
		).toBe(0);
		await rm(held, { recursive: true });
		await writeFile(held, "the picture");
		await sweepSupportData();
		expect(await uploadExists(copies.heldIconPath)).toBe(false);
		expect(await listed()).toBe(0);
	});
});

describe("a project with nobody else in it", () => {
	it("keeps its expense as a plain row, without the person's own category and envelope", async () => {
		const s = await small();
		const book = await adminDb.budgetBook.create({
			data: {
				currency: "ARS",
				startDate: new Date("2026-01-01T00:00:00Z"),
				startMonth: 202601,
				createdById: s.userId,
				members: { create: { userId: s.userId } },
				envelopes: { create: { name: "Trips", sortOrder: 1 } },
			},
			include: { envelopes: true },
		});
		const envelopeId = book.envelopes[0]?.id as string;
		const project = await fixtureDb.project.create({
			data: {
				name: "Alone",
				createdById: s.userId,
				participants: {
					create: {
						participantType: "user",
						participantId: s.userId,
						role: "ORGANIZER",
						budgetRouting: "ENVELOPE",
						budgetEnvelopeId: envelopeId,
					},
				},
			},
			include: { participants: true },
		});
		const { id } = await fixtureDb.sharedTransaction.create({
			data: {
				description: "Hotel",
				amount: 80,
				currency: "USD",
				date: new Date(),
				projectId: project.id,
				categoryId: s.category.id,
				paidByType: "user",
				paidById: s.userId,
				createdByType: "user",
				createdById: s.userId,
				splitParticipants: {
					create: {
						participantType: "user",
						participantId: s.userId,
						shareAmount: 80,
						categoryId: s.category.id,
						categorySource: "USER",
					},
				},
			},
			select: { id: true },
		});
		const rows = await exportAll(s.phone);
		const sealed = (table: string) =>
			rows.filter((r) => r.table === table).map((r) => r.row);
		expect(sealed("SharedTransaction")).toEqual([
			{ id, categoryId: s.category.id },
		]);
		expect(sealed("SplitParticipant")).toMatchObject([
			{ categoryId: s.category.id, categorySource: "USER" },
		]);
		expect(sealed("ProjectParticipant")).toMatchObject([
			{ budgetRouting: "ENVELOPE", budgetEnvelopeId: envelopeId },
		]);
		await upload(s.phone, rows);
		expect((await turnOn(s.phone, await digest(rows))).status).toBe(200);
		expect(
			await fixtureDb.sharedTransaction.findUnique({
				where: { id },
				include: { splitParticipants: true },
			}),
		).toMatchObject({
			description: "Hotel",
			categoryId: null,
			splitParticipants: [{ categoryId: null, categorySource: null }],
		});
		expect(
			await adminDb.projectParticipant.findUnique({
				where: { id: project.participants[0]?.id },
			}),
		).toMatchObject({ budgetRouting: "CATEGORY", budgetEnvelopeId: null });
	});
});

describe("an account's picture", () => {
	/** `small` with an account that has an uploaded picture. */
	async function pictured() {
		const s = await small();
		const { id } = await fixtureDb.assetAccount.create({
			data: {
				userId: s.userId,
				name: "Cash",
				type: "CASH",
				currency: "ARS",
				balance: 1,
			},
			select: { id: true },
		});
		return { ...s, accountId: id, path: await givePicture(s.userId, id) };
	}

	it("P38: refuses until the picture itself is among the sealed rows", async () => {
		const s = await pictured();
		const rows = await exportAll(s.phone);
		const image = rows.find((r) => String(r.table) === "AccountPicture");
		expect(image?.row).toEqual({
			accountId: s.accountId,
			image: (await readFile(join(env.UPLOAD_DIR, s.path))).toString("base64"),
		});
		// The path is the server's own and tells the phone nothing.
		expect(rows.find((r) => r.table === "AssetAccount")?.row).toMatchObject({
			iconKind: "IMAGE",
			iconValue: null,
		});
		await upload(s.phone, rows);
		await expectProblem(
			await turnOn(s.phone, await digest(rows.filter((r) => r !== image))),
			409,
			"protection_rows_changed",
		);
		expect(await uploadExists(s.path)).toBe(true);
		expect((await turnOn(s.phone, await digest(rows))).status).toBe(200);
		expect(await uploadExists(s.path)).toBe(false);
	});

	it("never reads or deletes a file that is not the account's, whatever the row says", async () => {
		const s = await pictured();
		const victim = `avatars/${randomUUID()}.webp`;
		await uploadFile(victim, Buffer.from("someone's face"), "image/webp");
		await adminDb.assetAccount.update({
			where: { id: s.accountId },
			data: { iconValue: victim },
			select: { id: true },
		});
		const rows = await exportAll(s.phone);
		// Nor hands it out: the account reads as one with no icon.
		expect(rows.some((r) => r.table === "AccountPicture")).toBe(false);
		expect(rows.find((r) => r.table === "AssetAccount")?.row).toMatchObject({
			iconKind: null,
			iconValue: null,
		});
		await upload(s.phone, rows);
		expect((await turnOn(s.phone, await digest(rows))).status).toBe(200);
		expect(await uploadExists(victim)).toBe(true);
	});
});

describe("P40: the shared history", () => {
	it("P40: loses the person's own category and envelope ids, whoever wrote the entry, and nothing else", async () => {
		const s = await small();
		const { user: bob } = await createTestUser();
		const bobs = await fixtureDb.category.create({
			data: { userId: bob.id, name: "Bob's", color: "blue" },
		});
		const share = (userId: string, categoryId: string) => ({
			participantType: "user",
			participantId: userId,
			shareAmount: "5",
			categoryId,
			categorySource: "USER",
		});
		const bare = (userId: string) => ({
			participantType: "user",
			participantId: userId,
			shareAmount: "5",
		});
		const mine = s.category.id;
		// [who wrote it, what it held, what it must hold after]
		const cases: [string, object, object][] = [
			[
				s.userId,
				{
					description: "Dinner",
					categoryId: mine,
					splitParticipants: [share(s.userId, mine), share(bob.id, bobs.id)],
				},
				{
					description: "Dinner",
					splitParticipants: [bare(s.userId), share(bob.id, bobs.id)],
				},
			],
			[
				bob.id,
				{
					categoryId: bobs.id,
					splitParticipants: [share(s.userId, mine), share(bob.id, bobs.id)],
				},
				{
					categoryId: bobs.id,
					splitParticipants: [bare(s.userId), share(bob.id, bobs.id)],
				},
			],
			[
				s.userId,
				{
					categoryId: { old: "deleted-since", new: null },
					notes: { old: "a", new: "b" },
				},
				{ notes: { old: "a", new: "b" } },
			],
			[
				s.userId,
				{ envelopeId: "archived-since", amountMinor: 750 },
				{ amountMinor: 750 },
			],
			// Not the person's: Bob's own, and one of Bob's nobody can place.
			[s.userId, { categoryId: bobs.id }, { categoryId: bobs.id }],
			[bob.id, { categoryId: "gone-too" }, { categoryId: "gone-too" }],
			// What a payment's undo compares with the stored row.
			[
				s.userId,
				{ previous: { rows: [{ id: "r1", forgiveEnvelopeId: null }] } },
				{ previous: { rows: [{ id: "r1", forgiveEnvelopeId: null }] } },
			],
		];
		const ids: string[] = [];
		for (const [actorId, changes] of cases)
			ids.push(
				(
					await adminDb.auditLogEntry.create({
						data: {
							actorType: "user",
							actorId,
							action: "EDITED",
							targetType: "SHARED_TRANSACTION",
							targetId: randomUUID(),
							changes,
						},
						select: { id: true },
					})
				).id,
			);
		expect((await turnOn(s.phone, s.sealed)).status).toBe(200);
		for (const [i, [, , after]] of cases.entries())
			expect(
				(
					await adminDb.auditLogEntry.findUnique({
						where: { id: ids[i] },
						select: { changes: true },
					})
				)?.changes,
				`entry ${i}`,
			).toEqual(after);
	});
});

/** Resolves once `count` other backends of this database wait for a lock. */
async function waiting(count: number) {
	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline) {
		const [row] = await adminDb.$queryRaw<{ n: number }[]>`
			SELECT count(*)::int AS n FROM pg_stat_activity
			WHERE datname = current_database() AND wait_event_type = 'Lock'`;
		if ((row?.n ?? 0) >= count) return;
		await new Promise((r) => setTimeout(r, 25));
	}
	throw new Error(`fewer than ${count} backends wait for a lock`);
}

/** A small account with keys, a category, an expense and a sealed copy of both. */
async function small() {
	const { user } = await createTestUser();
	await addKeys(user.id);
	const category = await fixtureDb.category.create({
		data: { userId: user.id, name: "Food", color: "teal" },
	});
	const expense = await fixtureDb.expense.create({
		data: {
			userId: user.id,
			title: "Lunch",
			amount: "12.50",
			currency: "ARS",
			date: new Date("2026-12-01T12:00:00Z"),
			amountInUSD: "0.01",
			exchangeRate: "1250",
			pricingSource: "manual",
			categoryId: category.id,
		},
	});
	const phone = await newPhone(user.id);
	await upload(phone, await exportAll(phone));
	const sealed = await digest(await openVault(phone));
	return { userId: user.id, category, expense, phone, sealed };
}

/** Nothing was deleted and the state did not move. */
async function untouched(userId: string, expenses = 1) {
	expect(await stateOf(userId)).toBe("OFF");
	expect(await adminDb.expense.count({ where: { userId } })).toBe(expenses);
}

// Not labeled P36: the server knows that a recovery key exists, not that the person confirmed it.
describe("the recovery key", () => {
	it("refuses an account with no keys, or keys without a recovery wrap or proof", async () => {
		const s = await small();
		await adminDb.protectionKeyWrap.deleteMany({
			where: { userId: s.userId, role: "ak-recovery" },
		});
		await expectProblem(
			await turnOn(s.phone, s.sealed),
			409,
			"recovery_unavailable",
		);
		await untouched(s.userId);

		const old = await small();
		await adminDb.$executeRaw`UPDATE "protection_key_set" SET "recoveryHash" = NULL WHERE "userId" = ${old.userId}`;
		await expectProblem(
			await turnOn(old.phone, old.sealed),
			409,
			"recovery_unavailable",
		);
		await untouched(old.userId);

		const bare = await small();
		await adminDb.protectionKeySet.deleteMany({
			where: { userId: bare.userId },
		});
		await expectProblem(
			await turnOn(bare.phone, bare.sealed),
			404,
			"not_found",
		);
		await untouched(bare.userId);
	});
});

describe("the sign-in secret", () => {
	const WRONG = "A".repeat(43);

	it("refuses a wrong one as keys/open does, and counts the try with it", async () => {
		const s = await small();
		await expectProblem(
			await turnOn(s.phone, s.sealed, { authKey: WRONG }),
			400,
			"wrong_password",
		);
		for (let i = 0; i < 4; i++)
			await expectProblem(
				await call("/me/protection/keys/open", {
					method: "POST",
					headers: s.phone.headers,
					body: { authKey: WRONG },
				}),
				400,
				"wrong_password",
			);
		// Five tries are spent between the two routes: the right one is not read.
		const spent = await turnOn(s.phone, s.sealed, { keepTries: true });
		expect(spent.headers.get("retry-after")).not.toBeNull();
		await expectProblem(spent, 429, "rate_limited");
		await untouched(s.userId);
	});

	it("refuses when the password changed between the check and the commit", async () => {
		const s = await small();
		const other = new Client({ connectionString: process.env.DATABASE_URL });
		await other.connect();
		try {
			await other.query("BEGIN");
			await other.query(
				`UPDATE "account" SET "password" = 'another' WHERE "userId" = $1`,
				[s.userId],
			);
			// The check reads the old hash; the commit waits for the change.
			const answer = turnOn(s.phone, s.sealed);
			await waiting(1);
			await other.query("COMMIT");
			await expectProblem(await answer, 409, "conflict");
		} finally {
			await other.end();
		}
		await untouched(s.userId);
	});
});

describe("P38: anything that changed", () => {
	it("P38: refuses when a row was added, edited or deleted, or a link changed, since it was sealed", async () => {
		const changes: Record<
			string,
			(s: Awaited<ReturnType<typeof small>>) => Promise<unknown>
		> = {
			added: (s) =>
				fixtureDb.category.create({
					data: { userId: s.userId, name: "New", color: "blue" },
				}),
			edited: (s) =>
				fixtureDb.expense.update({
					where: { id: s.expense.id },
					data: { title: "Dinner" },
				}),
			deleted: (s) =>
				adminDb.category.delete({
					where: { id: s.category.id },
					select: { id: true },
				}),
			income: (s) =>
				adminDb.user.update({
					where: { id: s.userId },
					data: { monthlyIncome: 100 },
				}),
			link: (s) =>
				fixtureDb.sharedTransaction.create({
					data: {
						description: "x",
						amount: 1,
						currency: "ARS",
						date: new Date(),
						categoryId: s.category.id,
						paidByType: "user",
						paidById: s.userId,
						createdByType: "user",
						createdById: s.userId,
					},
				}),
		};
		for (const [what, change] of Object.entries(changes)) {
			const s = await small();
			await change(s);
			const res = await turnOn(s.phone, s.sealed);
			expect((await res.json()).code, what).toBe("protection_rows_changed");
			await untouched(s.userId);
			// Sealing what changed is enough to go on.
			const again = await exportAll(s.phone);
			await upload(s.phone, again);
			expect((await turnOn(s.phone, await digest(again))).status, what).toBe(
				200,
			);
		}
	}, 60_000);

	it("P38: refuses when the vault's head is not the version the phone wrote", async () => {
		const s = await small();
		const other = await newPhone(s.userId);
		other.head = { ...s.phone.head };
		await upload(other, []);
		await expectProblem(
			await turnOn(s.phone, s.sealed),
			409,
			"protection_rows_changed",
		);
		await expectProblem(
			await turnOn(
				{ ...s.phone, head: { ...s.phone.head, id: "no-such-record" } },
				s.sealed,
			),
			409,
			"protection_rows_changed",
		);
		// The nonce of the record that is there, with another version.
		const { version } = other.head;
		await expectProblem(
			await turnOn(
				{ ...s.phone, head: { ...other.head, version: version + 1 } },
				s.sealed,
			),
			409,
			"protection_rows_changed",
		);
		await untouched(s.userId);
	});

	it("Y1: refuses the commit of a vault that was emptied since, though the head of the one in its place has the same id and version", async () => {
		const s = await small();
		// What the other phone read a moment before the last change.
		const older = (await exportAll(s.phone)).map((r) =>
			r.table === "Expense" ? { ...r, row: { ...r.row, amount: "1" } } : r,
		);
		expect((await openVault(s.phone)).length).toBeGreaterThan(0);
		const other = await newPhone(s.userId);
		await adminDb.vaultRecord.deleteMany({ where: { userId: s.userId } });
		await upload(other, older);
		expect(other.head).toMatchObject({
			id: s.phone.head.id,
			version: s.phone.head.version,
		});
		await expectProblem(
			await turnOn(s.phone, s.sealed),
			409,
			"protection_rows_changed",
		);
		await untouched(s.userId);
	});

	it("refuses an app that seals the records in an older form, or says nothing of it", async () => {
		const s = await small();
		for (const format of [null, 1, 3])
			await expectProblem(
				await turnOn(s.phone, s.sealed, { format }),
				400,
				"validation_failed",
			);
		await untouched(s.userId);
		expect((await turnOn(s.phone, s.sealed)).status).toBe(200);
	});

	it("a refused turn-on deletes no file", async () => {
		const { user } = await createTestUser();
		await addKeys(user.id);
		const held = await fixtureDb.assetAccount.create({
			data: {
				userId: user.id,
				name: "Cash",
				type: "CASH",
				currency: "ARS",
				balance: 1,
			},
			select: { id: true },
		});
		const copies = await seedCopies(user.id, held.id);
		const phone = await newPhone(user.id);
		await upload(phone, await exportAll(phone));
		await expectProblem(
			await turnOn(phone, "A".repeat(43)),
			409,
			"protection_rows_changed",
		);
		expect(await uploadExists(copies.iconPath)).toBe(true);
		expect(await uploadExists(copies.heldIconPath)).toBe(true);
		expect(await copies.exportExists()).toBe(true);
	});
});

// Two real connections. The writer is a plain client that holds its
// transaction open, as a slow request does.
describe("P38: a write in flight", () => {
	let writer: Client;
	beforeEach(async () => {
		writer = new Client({ connectionString: process.env.DATABASE_URL });
		await writer.connect();
	});
	afterEach(async () => {
		await writer.end();
	});

	it("P38: waits for an uncommitted choice on a membership that had none, then sees it and refuses", async () => {
		const s = await small();
		const project = await fixtureDb.project.create({
			data: {
				name: "Trip",
				createdById: s.userId,
				participants: {
					create: { participantType: "user", participantId: s.userId },
				},
			},
			include: { participants: true },
		});
		await writer.query("BEGIN");
		await writer.query(
			`UPDATE "project_participant" SET "excludeFromAnalytics" = true WHERE "id" = $1`,
			[project.participants[0]?.id],
		);
		const answer = turnOn(s.phone, s.sealed);
		await waiting(1);
		await writer.query("COMMIT");
		await expectProblem(await answer, 409, "protection_rows_changed");
		await untouched(s.userId);
	});

	const inFlight: Record<
		string,
		(s: Awaited<ReturnType<typeof small>>) => [string, unknown[]]
	> = {
		insert: (s) => [
			`INSERT INTO "needs_you_snooze" ("id", "userId", "itemId", "until") VALUES ($1, $2, 'x', now())`,
			[randomUUID(), s.userId],
		],
		update: (s) => [
			`UPDATE "expense" SET "amount" = 13 WHERE "id" = $1`,
			[s.expense.id],
		],
		delete: (s) => [`DELETE FROM "expense" WHERE "id" = $1`, [s.expense.id]],
	};

	for (const [kind, sql] of Object.entries(inFlight))
		it(`P38: waits for an uncommitted ${kind}, then sees it and refuses`, async () => {
			const s = await small();
			await writer.query("BEGIN");
			await writer.query(...sql(s));
			const answer = turnOn(s.phone, s.sealed);
			await waiting(1);
			await writer.query("COMMIT");
			await expectProblem(await answer, 409, "protection_rows_changed");
			await untouched(s.userId, kind === "delete" ? 0 : 1);
		});

	it("P38: goes through when the write in flight is rolled back", async () => {
		const s = await small();
		await writer.query("BEGIN");
		await writer.query(...(inFlight.update as (typeof inFlight)[string])(s));
		const answer = turnOn(s.phone, s.sealed);
		await waiting(1);
		await writer.query("ROLLBACK");
		expect((await answer).status).toBe(200);
		expect(await stateOf(s.userId)).toBe("ON");
	});

	/** An expense of somebody else, and the statement that files it under a category of the account's. */
	async function theirExpense(categoryId: string) {
		const { user } = await createTestUser();
		const { id } = await fixtureDb.expense.create({
			data: {
				userId: user.id,
				title: "Theirs",
				amount: 1,
				currency: "USD",
				exchangeRate: 1,
				amountInUSD: 1,
				date: new Date(),
				pricingSource: "MANUAL",
			},
			select: { id: true },
		});
		return {
			file: () =>
				writer.query(`UPDATE "expense" SET "categoryId" = $1 WHERE "id" = $2`, [
					categoryId,
					id,
				]),
			categoryId: async () =>
				(await adminDb.expense.findUniqueOrThrow({ where: { id } })).categoryId,
		};
	}

	it("waits for somebody else's row that is just coming to name one of the account's, then sees it and refuses", async () => {
		const s = await small();
		const theirs = await theirExpense(s.category.id);
		await writer.query("BEGIN");
		await theirs.file();
		const answer = turnOn(s.phone, s.sealed);
		await waiting(1);
		await writer.query("COMMIT");
		await expectProblem(await answer, 400, "bad_request");
		await untouched(s.userId);
		expect(await theirs.categoryId()).toBe(s.category.id);
	});

	it("lets nobody's row come to name one of the account's between the question and the delete", async () => {
		const s = await small();
		const theirs = await theirExpense(s.category.id);
		// Holds the commit after the question, before it deletes.
		await adminDb.protectionSharedLink.create({
			data: { userId: s.userId, entity: "SharedTransaction", rowId: "x" },
		});
		const gate = new Client({ connectionString: process.env.DATABASE_URL });
		await gate.connect();
		try {
			await gate.query("BEGIN");
			await gate.query(
				`SELECT 1 FROM "protection_shared_link" WHERE "userId" = $1 FOR UPDATE`,
				[s.userId],
			);
			const answer = turnOn(s.phone, s.sealed);
			await waiting(1);
			const late = theirs.file().then(
				() => "stored",
				(error: Error) => error.message,
			);
			await waiting(2);
			await gate.query("COMMIT");
			expect((await answer).status).toBe(200);
			expect(await late).toMatch(/violates foreign key constraint/);
			expect(await theirs.categoryId()).toBeNull();
		} finally {
			await gate.end();
		}
	});

	it("P25: a write that arrives during the commit waits for it and is then refused, whatever its snapshot", async () => {
		const s = await small();
		const job = await fixtureDb.exportJob.create({
			data: {
				userId: s.userId,
				kind: "x",
				params: {},
				timeZone: "UTC",
				expiresAt: new Date(Date.now() + 60_000),
			},
			select: { id: true },
		});
		// Holds the commit late: after its locks and deletes, before the state.
		await writer.query("BEGIN");
		await writer.query(
			`SELECT 1 FROM "export_job" WHERE "id" = $1 FOR UPDATE`,
			[job.id],
		);
		const answer = turnOn(s.phone, s.sealed);
		await waiting(1);
		const late = (
			id: string,
			isolationLevel: "ReadCommitted" | "RepeatableRead",
		) =>
			adminDb
				.$transaction(
					async (tx) => {
						// Takes the snapshot now, while the state is still OFF.
						await tx.$queryRaw`SELECT count(*)::int FROM "needs_you_snooze"`;
						await tx.needsYouSnooze.create({
							data: { id, userId: s.userId, itemId: id, until: new Date() },
						});
						return "stored";
					},
					{ isolationLevel, timeout: 20_000 },
				)
				.catch((error: unknown) => String(error));
		const [first, second] = [
			late(randomUUID(), "ReadCommitted"),
			late(randomUUID(), "RepeatableRead"),
		];
		await waiting(3);
		await writer.query("COMMIT");
		expect((await answer).status).toBe(200);
		expect(await first).toMatch(/Advanced protection is on/);
		expect(await second).toMatch(
			/Advanced protection is on|could not serialize|write conflict/i,
		);
		expect(
			await adminDb.needsYouSnooze.count({ where: { userId: s.userId } }),
		).toBe(0);
	}, 30_000);

	it("does not keep another person's shared write waiting: an event for the account goes in", async () => {
		const s = await small();
		const job = await fixtureDb.exportJob.create({
			data: {
				userId: s.userId,
				kind: "x",
				params: {},
				timeZone: "UTC",
				expiresAt: new Date(Date.now() + 60_000),
			},
			select: { id: true },
		});
		await writer.query("BEGIN");
		await writer.query(
			`SELECT 1 FROM "export_job" WHERE "id" = $1 FOR UPDATE`,
			[job.id],
		);
		const answer = turnOn(s.phone, s.sealed);
		await waiting(1);
		// The commit holds all its locks here. Its foreign key reads the user row.
		await adminDb.$transaction(async (tx) => {
			await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`;
			await tx.apiEvent.create({
				data: {
					userId: s.userId,
					actorUserId: "somebody-else",
					type: "shared_expense.updated",
					payload: { ids: {}, amounts: [], truncated: false },
					sourceEventId: randomUUID(),
				},
				select: { id: true },
			});
		});
		await writer.query("COMMIT");
		expect((await answer).status).toBe(200);
	});

	it("P25: a writer whose snapshot is older than the commit cannot store a row after it", async () => {
		const s = await small();
		await writer.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
		// The snapshot: this transaction reads the state as OFF from here on.
		await writer.query(`SELECT 1 FROM "needs_you_snooze"`);
		expect((await turnOn(s.phone, s.sealed)).status).toBe(200);
		await expect(
			writer.query(
				`INSERT INTO "needs_you_snooze" ("id", "userId", "itemId", "until") VALUES ($1, $2, 'x', now())`,
				[randomUUID(), s.userId],
			),
		).rejects.toThrow(/could not serialize|Advanced protection is on/);
		await writer.query("ROLLBACK");
		expect(
			await adminDb.needsYouSnooze.count({ where: { userId: s.userId } }),
		).toBe(0);
	});

	it("P38: runs again when it loses a deadlock to a writer", async () => {
		const s = await small();
		// The vault stands still for the commit, which already holds the user row;
		// the writer holds the vault's key set and asks for that row. The commit
		// waits longer, so it looks for a circle first and is ended.
		await writer.query("BEGIN");
		await writer.query(
			`SELECT 1 FROM "protection_key_set" WHERE "userId" = $1 FOR UPDATE`,
			[s.userId],
		);
		const answer = turnOn(s.phone, s.sealed);
		await waiting(1);
		await writer.query(`SELECT 1 FROM "user" WHERE "id" = $1 FOR SHARE`, [
			s.userId,
		]);
		await writer.query("COMMIT");
		expect((await answer).status).toBe(200);
		expect(await stateOf(s.userId)).toBe("ON");
	}, 30_000);
});

describe("a row that names two rows which go in one delete", () => {
	/** From the inventory and the catalog: the columns a delete of one table empties, where a row has two of them. */
	async function emptiedTogether() {
		const found = await adminDb.$queryRaw<{ table: string; column: string }[]>`
			SELECT f.relname::text AS "table", a.attname::text AS "column"
			FROM pg_constraint c JOIN pg_class f ON f.oid = c.conrelid
			JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
			WHERE c.contype = 'f' AND c.confdeltype = 'n' AND c.connamespace = 'public'::regnamespace`;
		const emptied = new Set(found.map((r) => `${r.table}.${r.column}`));
		return SEALED_MODELS.flatMap((model) => {
			const { table: name, refs }: SealedTable = SEALED_TABLES[model];
			const columns = Object.keys(refs).filter((c) =>
				emptied.has(`${name}.${c}`),
			);
			return [...new Set(Object.values(refs))]
				.map((target) => columns.filter((c) => refs[c] === target))
				.filter((together) => together.length > 1)
				.map((together) => `${model} ${together.join(" ")}`);
		});
	}

	it("turns on, and turning off brings every link back", async () => {
		const { userId, phone } = await small();
		const account = (name: string, type: "LIABILITY_LOAN" | "CASH") =>
			fixtureDb.assetAccount.create({
				data: { userId, name, type, currency: "ARS", balance: 1 },
				select: { id: true },
			});
		const loan = await account("Loan", "LIABILITY_LOAN");
		const cash = await account("Cash", "CASH");
		const book = await adminDb.budgetBook.create({
			data: {
				currency: "ARS",
				startDate: new Date("2026-01-01T00:00:00Z"),
				startMonth: 202601,
				createdById: userId,
				members: { create: { userId } },
			},
			select: { id: true },
		});
		await fixtureDb.envelope.create({
			data: {
				bookId: book.id,
				name: "Pay it off",
				sortOrder: 1,
				targetLiabilityId: loan.id,
				wealthAccountId: cash.id,
			},
		});
		await adminDb.transfer.create({
			data: {
				userId,
				fromAccountId: cash.id,
				toAccountId: loan.id,
				fromAmount: 1,
				fromCurrency: "ARS",
				toAmount: 1,
				toCurrency: "ARS",
				kind: "DEBT_PAYMENT",
				date: new Date("2026-12-01T12:00:00Z"),
			},
		});
		expect(await emptiedTogether()).toEqual([
			"Transfer fromAccountId toAccountId",
			"Envelope targetLiabilityId wealthAccountId",
		]);

		const rows = await protect(phone);
		expect(await stateOf(userId)).toBe("ON");
		await stage(phone, rows);
		await expectBody(await turnOff(phone, rows), contract.protection.turnOff);
		const back = await exportAll(phone);
		const row = (table: string) => back.find((r) => r.table === table)?.row;
		expect(row("Envelope")).toMatchObject({
			targetLiabilityId: loan.id,
			wealthAccountId: cash.id,
		});
		expect(row("Transfer")).toMatchObject({
			fromAccountId: cash.id,
			toAccountId: loan.id,
		});
		expect(await digest(back)).toBe(await digest(rows));
	});
});

describe("an import", () => {
	const startImport = (userId: string, status: ImportJobStatus) =>
		fixtureDb.importJob.create({
			data: {
				userId,
				status,
				type: "CSV",
				fileName: "bank.csv",
				fileSize: 3,
				fileType: "csv",
			},
		});
	const jobsOf = (userId: string) =>
		adminDb.importJob.count({ where: { userId } });
	const reasonOf = async (res: Response) => [
		res.status,
		((await res.json()) as { reason?: string }).reason,
	];
	/** The first page, which the phone reads before it seals anything. */
	const firstPage = (phone: Phone) =>
		call("/me/protection/rows", { headers: phone.headers });
	const OVER: readonly ImportJobStatus[] = ["COMPLETED", "FAILED", "CANCELLED"];

	it.each(Object.values(ImportJobStatus))(
		"that is %s stops it before anything is sealed and in the commit, unless it is over",
		async (status) => {
			const s = await small();
			await startImport(s.userId, status);
			const page = await firstPage(s.phone);
			if (OVER.includes(status)) {
				expect(page.status).toBe(200);
				expect((await turnOn(s.phone, s.sealed)).status).toBe(200);
				expect(await jobsOf(s.userId)).toBe(0);
				return;
			}
			expect(await reasonOf(page)).toEqual([409, "import_waiting"]);
			const refused = await turnOn(s.phone, s.sealed);
			expect(await reasonOf(refused)).toEqual([409, "import_waiting"]);
			await untouched(s.userId);
			expect(await jobsOf(s.userId)).toBe(1);
		},
	);

	it("of somebody else is in nobody's way", async () => {
		const s = await small();
		const { user: other } = await createTestUser();
		await startImport(other.id, "READY_FOR_REVIEW");
		expect((await firstPage(s.phone)).status).toBe(200);
		expect((await turnOn(s.phone, s.sealed)).status).toBe(200);
		expect(await jobsOf(other.id)).toBe(1);
	});

	it("that starts while the commit waits is seen by it, and stays", async () => {
		const s = await small();
		expect((await firstPage(s.phone)).status).toBe(200);
		const writer = new Client({ connectionString: process.env.DATABASE_URL });
		await writer.connect();
		try {
			// As holdUnprotected and createJob do it.
			await writer.query("BEGIN");
			await writer.query(`SELECT 1 FROM "user" WHERE "id" = $1 FOR SHARE`, [
				s.userId,
			]);
			await writer.query(
				`INSERT INTO "import_job" ("id", "userId", "type", "fileName", "fileSize", "fileType")
				 VALUES ($1, $2, 'CSV', 'bank.csv', 3, 'csv')`,
				[randomUUID(), s.userId],
			);
			const answer = turnOn(s.phone, s.sealed);
			await waiting(1);
			await writer.query("COMMIT");
			expect(await reasonOf(await answer)).toEqual([409, "import_waiting"]);
		} finally {
			await writer.end();
		}
		await untouched(s.userId);
		expect(await jobsOf(s.userId)).toBe(1);
		// Written past the client that seals.
		await adminDb.importJob.deleteMany({ where: { userId: s.userId } });
	});
});

describe("a budget with someone else in it", () => {
	it("refuses: the book stays, and it names the person's own categories", async () => {
		const s = await small();
		const { user: other } = await createTestUser();
		await adminDb.budgetBook.create({
			data: {
				currency: "ARS",
				startDate: new Date("2026-01-01T00:00:00Z"),
				startMonth: 202601,
				createdById: s.userId,
				members: { create: [{ userId: s.userId }, { userId: other.id }] },
			},
		});
		const rows = await exportAll(s.phone);
		expect(rows.some((r) => r.table === "BudgetBook")).toBe(false);
		await expectProblem(await turnOn(s.phone, s.sealed), 409, "conflict");
		await untouched(s.userId);
	});
});

describe("a row its owner cannot read", () => {
	it("is never deleted unsealed: the commit refuses", async () => {
		const s = await small();
		// A personal book whose creator is no member: the book is theirs, and
		// row-level security hides what is in it from them.
		const book = await adminDb.budgetBook.create({
			data: {
				currency: "ARS",
				startDate: new Date("2026-01-01T00:00:00Z"),
				startMonth: 202601,
				createdById: s.userId,
				groups: { create: { name: "Hidden", sortOrder: 1 } },
			},
		});
		const rows = await exportAll(s.phone);
		expect(rows.some((r) => r.table === "BudgetBook")).toBe(true);
		expect(rows.some((r) => r.table === "EnvelopeGroup")).toBe(false);
		await upload(s.phone, rows);
		await expectProblem(
			await turnOn(s.phone, await digest(rows)),
			500,
			"internal",
		);
		await untouched(s.userId);
		expect(
			await adminDb.envelopeGroup.count({ where: { bookId: book.id } }),
		).toBe(1);
	});
});

describe("who may turn it on", () => {
	it("is refused for a token, without the flag, and for a digest that is no digest", async () => {
		const s = await small();
		const api = await apiKeyFor(s.userId, ["read", "write:money"]);
		await expectProblem(
			await turnOn({ ...s.phone, headers: { "x-api-key": api } }, s.sealed),
			403,
			"missing_scope",
		);
		flag.on = false;
		try {
			await expectProblem(
				await turnOn(s.phone, s.sealed),
				501,
				"not_implemented",
			);
		} finally {
			flag.on = true;
		}
		await expectProblem(
			await turnOn(s.phone, "short"),
			400,
			"validation_failed",
		);
		await untouched(s.userId);
	});

	it("turns an empty account on", async () => {
		const { user } = await createTestUser();
		await addKeys(user.id);
		await protect(await newPhone(user.id));
		expect(await stateOf(user.id)).toBe("ON");
	});
});
