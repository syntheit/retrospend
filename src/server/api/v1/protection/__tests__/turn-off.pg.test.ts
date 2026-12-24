/**
 * Turning protection off, end to end: the phone opens its vault, stages every
 * row and commits. The rows are read with the owner's own client before turning
 * on and after turning off, whole, and compared table by table; the figures are
 * read through the API at both points.
 *
 * P41: every row and figure comes back. P53: the links from shared costs to own
 * categories and envelopes survive both ways. P55: an aborted or refused
 * turn-off leaves protection on and no plain copy.
 */
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { contract } from "@retrospend/api-contract";
import {
	SEALED_MODELS,
	SEALED_TABLES,
	type SealedTable,
} from "@retrospend/api-contract/protection-inventory";
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { env } from "~/env";
import { createUserScopedDb } from "~/server/db";
import { isPictureOf } from "~/server/services/accounts/picture";
import { sweepSupportData } from "~/server/services/api-v1/retention-sweep";
import {
	addKeys,
	cleanUpKeys,
	type FullAccount,
	fullAccount,
} from "~/server/services/protection/switch-test-support";
import {
	dropParityRates,
	type RateSeed,
	seedParityRates,
} from "~/test/parity/rates";
import {
	adminDb,
	asMobile,
	call,
	createTestUser,
	expectBody,
	expectProblem,
	fixtureDb,
} from "../../core/__tests__/harness";
import { givePicture, picture, uploadExists } from "./switch-copies";
import {
	exportAll,
	newPhone,
	openVault,
	type Phone,
	protect,
	stage,
	stagePage,
	turnOff,
	upload,
} from "./switch-phone";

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

type Row = Record<string, unknown>;
type Finder = { findMany(args: object): Promise<Row[]> };

/** Every sealed row of the account, every column, as its owner reads it. */
async function dump(userId: string, bookId: string) {
	const db = createUserScopedDb(userId);
	const out: Record<string, Row[]> = {};
	for (const model of SEALED_MODELS) {
		const spec: SealedTable = SEALED_TABLES[model];
		const delegate = (db as unknown as Record<string, Finder>)[
			model.charAt(0).toLowerCase() + model.slice(1)
		] as Finder;
		out[model] = await delegate.findMany({
			where: { user: { userId }, creator: { id: bookId }, book: { bookId } }[
				spec.owner
			],
			orderBy: spec.key.map((column) => ({ [column]: "asc" })),
		});
	}
	return out;
}

/** The one column a turn-off writes anew: where an account's picture is stored. */
const withoutPath = (rows: Row[] | undefined) =>
	rows?.map((r) => (r.iconKind === "IMAGE" ? { ...r, iconValue: null } : r));

const settingsOf = (userId: string) =>
	adminDb.user.findUniqueOrThrow({
		where: { id: userId },
		select: {
			monthlyIncome: true,
			monthlyIncomeCurrency: true,
			defaultAccounts: true,
			protectionState: true,
		},
	});

/** The shared rows that point at the person's categories and envelopes, whole. */
const sharedOf = async ({ ledger, links }: FullAccount) => ({
	shared: await fixtureDb.sharedTransaction.findMany({
		where: { splitParticipants: { some: { participantId: ledger.userId } } },
		orderBy: { id: "asc" },
	}),
	shares: await adminDb.splitParticipant.findMany({
		where: {
			transaction: {
				splitParticipants: { some: { participantId: ledger.userId } },
			},
		},
		orderBy: { id: "asc" },
	}),
	memberships: await adminDb.projectParticipant.findMany({
		where: {
			OR: [{ participantId: ledger.userId }, { id: links.bobMembershipId }],
		},
		orderBy: { id: "asc" },
	}),
	forgiven: await fixtureDb.settlement.findUnique({
		where: { id: links.forgivenId },
	}),
});

const FIGURES = [
	"/accounts",
	"/accounts/summary",
	"/accounts/net-worth",
	"/figures/glance",
	"/budget/month",
	"/budget/history",
	"/budget/payoff-plan",
	"/recurring",
	"/people",
];

/**
 * Lists of rows sorted by id: the seed gives its accounts one createdAt, and
 * the order of a tie is the database's to choose. Every value is compared.
 */
function byId(value: unknown): unknown {
	if (Array.isArray(value)) {
		const items = value.map(byId);
		const idOf = (v: unknown) => (v as { id?: unknown } | null)?.id;
		return items.every((v) => typeof idOf(v) === "string")
			? items.sort((a, b) => (String(idOf(a)) < String(idOf(b)) ? -1 : 1))
			: items;
	}
	if (typeof value !== "object" || value === null) return value;
	return Object.fromEntries(
		Object.entries(value).map(([k, v]) => [k, byId(v)]),
	);
}

/** Each figure route's answer, at one frozen instant so "as of" reads the same. */
async function figures(headers: Record<string, string>) {
	const out: Record<string, unknown> = {};
	vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-24T15:00:00Z") });
	try {
		for (const path of FIGURES) {
			const res = await call(path, { headers });
			const text = await res.text();
			expect(res.status, `${path} ${text}`).toBe(200);
			out[path] = byId(
				JSON.parse(text.replace(/\/accounts\/[\w-]+\.webp/g, "/accounts/x")),
			);
		}
	} finally {
		vi.useRealTimers();
	}
	return out;
}

const stagedCount = (userId: string) =>
	adminDb.protectionRestoreRow.count({ where: { userId } });
const vaultCount = async (userId: string) =>
	(
		await adminDb.$queryRaw<{ n: number }[]>`
			SELECT count(*)::int AS n FROM "vault_record" WHERE "userId" = ${userId}`
	)[0]?.n ?? -1;

let rates: RateSeed;
beforeAll(async () => {
	rates = await seedParityRates(30);
}, 60_000);
afterAll(async () => {
	await dropParityRates(rates);
	await cleanUpKeys();
});

describe("P41: on and off again", () => {
	let account: FullAccount;
	let phone: Phone;
	let before: Record<string, unknown>;
	let after: Record<string, unknown>;
	let strangerExpense: string;

	beforeAll(async () => {
		account = await fullAccount(5);
		const { userId, bookId, bobId } = account.ledger;
		await givePicture(userId, account.ledger.accountIds[2] as string);
		await addKeys(userId);
		phone = await newPhone(userId);
		const other = await asMobile(userId);
		// Read once first: reads close months and value rows, and they write.
		await figures(phone.headers);
		const read = async () => ({
			rows: await dump(userId, bookId),
			settings: await settingsOf(userId),
			shared: await sharedOf(account),
		});
		before = { ...(await read()), figures: await figures(phone.headers) };
		await protect(phone);
		expect((await settingsOf(userId)).protectionState).toBe("ON");

		// Someone else's expense the person cannot see, named by a hostile client.
		strangerExpense = (
			await fixtureDb.sharedTransaction.create({
				data: {
					description: "not yours",
					amount: 1,
					currency: "ARS",
					date: new Date(),
					paidByType: "user",
					paidById: bobId,
					createdByType: "user",
					createdById: bobId,
				},
				select: { id: true },
			})
		).id;
		const rows: WireRecord[] = [
			...(await openVault(phone)),
			{
				table: "SharedTransaction",
				row: {
					id: strangerExpense,
					categoryId: account.ledger.categoryIds[0] as string,
				},
			},
			{
				table: "ProjectParticipant",
				row: {
					id: account.links.bobMembershipId,
					budgetRouting: "CATEGORY",
					budgetEnvelopeId: null,
					excludeFromAnalytics: false,
				},
			},
		];
		await stage(phone, rows);
		// The other session comes in while protection is on.
		expect((await call("/vault/changes", { headers: other })).status).toBe(401);
		const late = await asMobile(userId);
		expect(
			await expectBody(await turnOff(phone, rows), contract.protection.turnOff),
		).toEqual({ state: "OFF", signedOut: 1 });
		expect((await call("/me", { headers: late })).status).toBe(401);
		after = { ...(await read()), figures: await figures(phone.headers) };
	}, 240_000);

	it("P41: restores every row of every sealed table, balances, counted units, versions and stamps included", () => {
		const [was, is] = [before.rows, after.rows] as Record<string, Row[]>[];
		for (const model of SEALED_MODELS) {
			expect(was?.[model]?.length, model).toBeGreaterThan(0);
			expect(withoutPath(is?.[model]), model).toEqual(
				withoutPath(was?.[model]),
			);
		}
		expect(after.settings).toEqual(before.settings);
	});

	it("P41: stores an account's picture again, as a file of that account under a new path", async () => {
		const id = account.ledger.accountIds[2] as string;
		const pathIn = (state: Record<string, unknown>) =>
			(state.rows as Record<string, Row[]>).AssetAccount?.find(
				(a) => a.id === id,
			)?.iconValue as string;
		const [was, is] = [pathIn(before), pathIn(after)];
		expect(is).not.toBe(was);
		expect(isPictureOf(id, is)).toBe(true);
		expect(await uploadExists(was)).toBe(false);
		const { format, width } = await sharp(
			await readFile(join(env.UPLOAD_DIR, is)),
		).metadata();
		expect([format, width]).toEqual(["webp", 256]);
		// It is in use: nothing deletes it later.
		expect(await adminDb.pendingFile.count({ where: { path: is } })).toBe(0);
	});

	it("P41: shows every figure as it was", () => {
		expect(after.figures).toEqual(before.figures);
	});

	it("P53: links shared costs to the same categories and envelopes, and changes nothing else on them", () => {
		expect(after.shared).toEqual(before.shared);
		const { links, ledger } = account;
		const shared = after.shared as Awaited<ReturnType<typeof sharedOf>>;
		expect(shared.shares.find((s) => s.id === links.shareId)).toMatchObject({
			categoryId: ledger.categoryIds[1],
			categorySource: "USER",
		});
		const member = (id: string) => shared.memberships.find((m) => m.id === id);
		expect(member(links.membershipId)).toMatchObject({
			budgetRouting: "ENVELOPE",
			budgetEnvelopeId: ledger.envelopeIds[2],
			excludeFromAnalytics: true,
		});
		expect(member(links.outOfBudgetId)).toMatchObject({
			budgetRouting: "NOT_IN_BUDGET",
			budgetEnvelopeId: null,
			excludeFromAnalytics: false,
		});
		// The hostile row that named Bob's membership changed nothing on it.
		expect(member(links.bobMembershipId)).toMatchObject({
			budgetRouting: "NOT_IN_BUDGET",
			excludeFromAnalytics: true,
		});
		expect(shared.forgiven?.forgiveEnvelopeId).toBe(ledger.envelopeIds[3]);
	});

	it("never links a shared row the person has no part in", async () => {
		expect(
			await adminDb.sharedTransaction.findUnique({
				where: { id: strangerExpense },
				select: { categoryId: true },
			}),
		).toEqual({ categoryId: null });
	});

	it("empties the vault and the staging table, keeps the keys, and can go on again", async () => {
		const { userId } = account.ledger;
		expect(await vaultCount(userId)).toBe(0);
		expect(await stagedCount(userId)).toBe(0);
		expect(
			(await call("/me/protection/keys", { headers: phone.headers })).status,
		).toBe(200);
		const again = await newPhone(userId);
		await protect(again);
		expect((await settingsOf(userId)).protectionState).toBe("ON");
	}, 60_000);
});

/** A protected account with a category, an expense in it and an empty budget. */
async function protectedSmall() {
	const { user } = await createTestUser();
	await addKeys(user.id);
	const category = await fixtureDb.category.create({
		data: { userId: user.id, name: "Food", color: "teal" },
	});
	await fixtureDb.expense.create({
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
	await adminDb.budgetBook.create({
		data: {
			currency: "ARS",
			startDate: new Date("2026-01-01T00:00:00Z"),
			startMonth: 202601,
			createdById: user.id,
			members: { create: { userId: user.id } },
		},
	});
	const phone = await newPhone(user.id);
	const rows = await protect(phone);
	const of = (table: string) =>
		rows.find((r) => r.table === table) as WireRecord;
	return { userId: user.id, phone, rows, of };
}

/** An envelope with nothing set, in wire form; its id and book are the test's. */
const ENVELOPE = {
	groupId: null,
	name: "Home",
	icon: null,
	color: null,
	kind: "MONTHLY",
	sortOrder: 1,
	targetAmount: null,
	targetMode: "REFILL",
	targetCadence: "MONTH",
	targetMonthlyAmount: null,
	targetCurrency: null,
	targetDueDate: null,
	targetRepeat: null,
	targetStartMonth: null,
	targetTemplateId: null,
	targetLiabilityId: null,
	leftoverRule: "CARRY",
	leftoverSweepToId: null,
	wealthAccountId: null,
	wealthDedicated: false,
	limitUndo: null,
	archivedAt: null,
	version: 0,
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-01T00:00:00.000Z",
};

/** Protection is on, the vault is whole and no plain row came back. */
async function stillProtected(userId: string, vault: number) {
	expect((await settingsOf(userId)).protectionState).toBe("ON");
	expect(await vaultCount(userId)).toBe(vault);
	expect(await adminDb.expense.count({ where: { userId } })).toBe(0);
	expect(await adminDb.category.count({ where: { userId } })).toBe(0);
}

describe("what the phone did while protection was on", () => {
	it("P41: comes back: a new row, an edit, and not what was deleted", async () => {
		const s = await protectedSmall();
		const expense = s.of("Expense");
		const rows: WireRecord[] = [
			...s.rows.filter((r) => r.table !== "Expense"),
			{
				table: "Expense",
				row: { ...expense.row, id: "made-on-the-phone", title: "Dinner" },
			},
		];
		await stage(s.phone, rows);
		expect((await turnOff(s.phone, rows)).status).toBe(200);
		const stored = await createUserScopedDb(s.userId).expense.findMany({
			where: { userId: s.userId },
			select: { id: true, title: true },
		});
		expect(stored).toEqual([{ id: "made-on-the-phone", title: "Dinner" }]);
		// A device with an old cursor hears that the other one is gone.
		const [stamp] = await adminDb.$queryRaw<{ op: string }[]>`
			SELECT "op" FROM "sync_change"
			WHERE "userId" = ${s.userId} AND "entityId" = ${String(expense.row.id)}`;
		expect(stamp?.op).toBe("D");
	});

	it("leaves out a favorite whose public rate is gone, and brings the rest", async () => {
		const { user } = await createTestUser();
		await addKeys(user.id);
		const rate = (currency: string) =>
			adminDb.exchangeRate.create({
				data: {
					date: new Date("2020-01-01"),
					currency,
					rate: 2,
					type: randomUUID().slice(0, 30),
				},
			});
		const [gone, kept] = [await rate("QQA"), await rate("QQB")];
		await adminDb.exchangeRateFavorite.createMany({
			data: [
				{ userId: user.id, exchangeRateId: gone.id, order: 1 },
				{ userId: user.id, exchangeRateId: kept.id, order: 2 },
			],
		});
		const phone = await newPhone(user.id);
		const rows = await protect(phone);
		await adminDb.exchangeRate.delete({ where: { id: gone.id } });
		await stage(phone, rows);
		expect((await turnOff(phone, rows)).status).toBe(200);
		expect(
			await adminDb.exchangeRateFavorite.findMany({
				where: { userId: user.id },
				select: { exchangeRateId: true, order: true },
			}),
		).toEqual([{ exchangeRateId: kept.id, order: 2 }]);
		await adminDb.exchangeRate.delete({ where: { id: kept.id } });
	});
});

describe("what a hostile phone sends back", () => {
	const account = (userId: string, row: object) => ({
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
	});

	const image = async () => (await picture()).toString("base64");

	it("gets no picture stored for a turn-off that fails, or for an account id that would leave the folder", async () => {
		const s = await protectedSmall();
		const good = account(s.userId, { iconKind: "IMAGE" });
		// Other test files upload at the same time: only this account's count.
		const files = async () => {
			const names = await readdir(env.UPLOAD_DIR, { recursive: true });
			return names.filter(
				(n) => n.includes(String(good.row.id)) || n.includes("escaped"),
			);
		};
		const pictureOf = async (accountId: unknown) => ({
			table: "AccountPicture",
			row: { accountId, image: await image() },
		});
		const bad = account(s.userId, {
			id: "../escaped",
			iconKind: "IMAGE",
		});
		const cases = [
			// Stored before the commit, which then refuses the category.
			[
				good,
				await pictureOf(good.row.id),
				{
					...s.of("Expense"),
					row: { ...s.of("Expense").row, id: "x", categoryId: "nobody's" },
				},
			],
			[good],
			// A picture for an account that shows none: nothing would name the file.
			[
				{ ...good, row: { ...good.row, iconKind: null } },
				await pictureOf(good.row.id),
			],
			[bad, await pictureOf(bad.row.id)],
			[
				good,
				{
					table: "AccountPicture",
					row: {
						accountId: good.row.id,
						image: Buffer.from("no image").toString("base64"),
					},
				},
			],
		];
		for (const extra of cases) {
			const rows = [...s.rows, ...extra] as unknown as WireRecord[];
			await stage(s.phone, rows);
			await expectProblem(await turnOff(s.phone, rows), 400, "bad_request");
			await call("/me/protection/off/rows", {
				method: "DELETE",
				headers: s.phone.headers,
				idempotent: true,
			});
			expect(await files()).toEqual([]);
		}
		expect((await settingsOf(s.userId)).protectionState).toBe("ON");
	});

	it("cannot name an uploaded file: the row is refused before it is kept", async () => {
		const s = await protectedSmall();
		const named = account(s.userId, {
			iconKind: "IMAGE",
			iconValue: `avatars/${randomUUID()}.webp`,
		});
		await expectProblem(await stagePage(s.phone, [named]), 400, "bad_request");
		expect(await stagedCount(s.userId)).toBe(0);
	});

	it("cannot file another member's expense as a viewer, nor link a share or a payment that is not theirs", async () => {
		const s = await protectedSmall();
		const { user: bob } = await createTestUser();
		const { user: carol } = await createTestUser();
		const category = s.of("Category").row.id as string;
		const expense = (projectId: string | null, people: string[]) =>
			fixtureDb.sharedTransaction.create({
				data: {
					description: "Bob's",
					amount: 10,
					currency: "ARS",
					date: new Date(),
					projectId,
					paidByType: "user",
					paidById: bob.id,
					createdByType: "user",
					createdById: bob.id,
					splitParticipants: {
						create: people.map((participantId) => ({
							participantType: "user" as const,
							participantId,
							shareAmount: 5,
						})),
					},
				},
				include: { splitParticipants: true },
			});
		const projectWith = async (role: "VIEWER" | "EDITOR") =>
			(
				await fixtureDb.project.create({
					data: {
						name: role,
						createdById: bob.id,
						participants: {
							create: {
								participantType: "user",
								participantId: s.userId,
								role,
							},
						},
					},
					select: { id: true },
				})
			).id;
		// On the split, but only a viewer; an editor, but not on the split; and
		// one the normal route would let them file.
		const viewed = await expense(await projectWith("VIEWER"), [
			bob.id,
			s.userId,
		]);
		const edited = await projectWith("EDITOR");
		const notOn = await expense(edited, [bob.id]);
		const allowed = await expense(edited, [bob.id, s.userId]);
		const forgiven = (from: string, to: string) =>
			adminDb.settlement.create({
				data: {
					fromParticipantType: "user",
					fromParticipantId: from,
					toParticipantType: "user",
					toParticipantId: to,
					amount: 1,
					currency: "ARS",
					kind: "FORGIVE",
					status: "FINALIZED",
				},
				select: { id: true },
			});
		const others = await forgiven(bob.id, carol.id);
		const theirs = await forgiven(s.userId, bob.id);
		const bobsShare = viewed.splitParticipants.find(
			(p) => p.participantId === bob.id,
		)?.id as string;
		const envelope = randomUUID();
		const link = (table: string, row: object) =>
			({ table, row }) as unknown as WireRecord;
		const rows: WireRecord[] = [
			...s.rows,
			link("Envelope", {
				...ENVELOPE,
				id: envelope,
				bookId: s.of("BudgetBook").row.id,
			}),
			...[viewed.id, notOn.id, allowed.id].map((id) =>
				link("SharedTransaction", { id, categoryId: category }),
			),
			link("SplitParticipant", {
				id: bobsShare,
				categoryId: category,
				categorySource: "USER",
			}),
			...[others.id, theirs.id].map((id) =>
				link("Settlement", { id, forgiveEnvelopeId: envelope }),
			),
		];
		await stage(s.phone, rows);
		expect((await turnOff(s.phone, rows)).status).toBe(200);
		const filed = await adminDb.sharedTransaction.findMany({
			where: { categoryId: category },
			select: { id: true },
		});
		expect(filed).toEqual([{ id: allowed.id }]);
		expect(
			await adminDb.splitParticipant.count({ where: { categoryId: category } }),
		).toBe(0);
		expect(
			await adminDb.settlement.count({
				where: { forgiveEnvelopeId: envelope },
			}),
		).toBe(0);
	});
});

describe("P55: a turn-off that does not finish", () => {
	it("P55: an abort removes every staged row and leaves protection on", async () => {
		const s = await protectedSmall();
		const vault = await vaultCount(s.userId);
		await stage(s.phone, s.rows);
		expect(await stagedCount(s.userId)).toBe(s.rows.length);
		const res = await call("/me/protection/off/rows", {
			method: "DELETE",
			headers: s.phone.headers,
			idempotent: true,
		});
		expect(await res.json()).toEqual({ removed: s.rows.length });
		expect(await stagedCount(s.userId)).toBe(0);
		await stillProtected(s.userId, vault);
		// The rows are gone, so the same commit has nothing to write.
		await expectProblem(
			await turnOff(s.phone, s.rows),
			409,
			"protection_rows_changed",
		);
	});

	it("P55: staged rows expire: a commit no longer sees them and the sweep removes them", async () => {
		const s = await protectedSmall();
		const vault = await vaultCount(s.userId);
		await stage(s.phone, s.rows);
		const other = await protectedSmall();
		await stage(other.phone, other.rows);
		await adminDb.protectionRestoreRow.updateMany({
			where: { userId: s.userId },
			data: { expiresAt: new Date(Date.now() - 1_000) },
		});
		await expectProblem(
			await turnOff(s.phone, s.rows),
			409,
			"protection_rows_changed",
		);
		await sweepSupportData();
		expect(await stagedCount(s.userId)).toBe(0);
		expect(await stagedCount(other.userId)).toBe(other.rows.length);
		await stillProtected(s.userId, vault);
	});

	it("P55: a refused commit writes nothing: a stale vault, other rows, or rows that do not fit", async () => {
		const { user: bob } = await createTestUser();
		const bobs = await fixtureDb.category.create({
			data: { userId: bob.id, name: "Bob's", color: "blue" },
		});
		const s = await protectedSmall();
		const change = (
			table: string,
			row: Record<string, unknown>,
		): WireRecord[] =>
			s.rows.map((r) =>
				r.table === table
					? ({ ...r, row: { ...r.row, ...row } } as WireRecord)
					: r,
			);
		const vault = await vaultCount(s.userId);
		const cases: [string, WireRecord[], number, string][] = [
			// Named and digested right, but wrong to store.
			[
				"a stranger's category",
				change("Expense", { categoryId: bobs.id }),
				400,
				"bad_request",
			],
			[
				"a row of another person",
				change("Category", { userId: bob.id }),
				400,
				"bad_request",
			],
			[
				"another person's settings",
				change("User", { id: bob.id }),
				400,
				"bad_request",
			],
			[
				"no settings row",
				s.rows.filter((r) => r.table !== "User"),
				400,
				"bad_request",
			],
			[
				"a taken id",
				change("Category", { id: bobs.id }).map((r) =>
					r.table === "Expense"
						? { ...r, row: { ...r.row, categoryId: bobs.id } }
						: r,
				),
				400,
				"bad_request",
			],
			[
				"a value a check refuses",
				change("Expense", { inType: "INCOME" }),
				400,
				"bad_request",
			],
			[
				"a name no enum has",
				change("Category", { color: "no-color" }),
				400,
				"bad_request",
			],
			[
				"a number too large",
				change("Expense", { amountInUSD: "99999999999.5" }),
				400,
				"bad_request",
			],
			// Stored, but as a book the account does not own alone: not read back.
			[
				"a book that is not personal",
				change("BudgetBook", { isPersonal: false }),
				400,
				"bad_request",
			],
		];
		for (const [what, rows, status, code] of cases) {
			await stage(s.phone, rows);
			const res = await turnOff(s.phone, rows);
			expect([what, res.status, (await res.json()).code]).toEqual([
				what,
				status,
				code,
			]);
			await stillProtected(s.userId, vault);
			await call("/me/protection/off/rows", {
				method: "DELETE",
				headers: s.phone.headers,
				idempotent: true,
			});
		}
		// The digest of other rows than the staged ones.
		await stage(s.phone, s.rows);
		await expectProblem(
			await turnOff(s.phone, change("Expense", { title: "Dinner" })),
			409,
			"protection_rows_changed",
		);
		// Another phone wrote to the vault since.
		const second = await newPhone(s.userId);
		second.head = { ...s.phone.head };
		await upload(second, []);
		await expectProblem(
			await turnOff(s.phone, s.rows),
			409,
			"protection_rows_changed",
		);
		await stillProtected(s.userId, vault);
		// With the head pulled again it goes through.
		s.phone.head = second.head;
		expect((await turnOff(s.phone, s.rows)).status).toBe(200);
	}, 60_000);

	it("refuses a row that does not fit the inventory before it is kept, and keeps a row sent twice once", async () => {
		const s = await protectedSmall();
		const expense = s.of("Expense");
		const bad: unknown[][] = [
			[{ table: "Session", row: { id: "x" } }],
			[{ table: "Expense", row: { id: "x" } }],
			[{ table: "Expense", row: { ...expense.row, amount: 12.5 } }],
			[{ table: "Expense", row: { ...expense.row, amountInUSD: "0.005" } }],
			[expense, expense],
		];
		for (const rows of bad)
			await expectProblem(await stagePage(s.phone, rows), 400, "bad_request");
		expect(await stagedCount(s.userId)).toBe(0);
		await stagePage(s.phone, [expense]);
		const res = await stagePage(s.phone, [
			{ ...expense, row: { ...expense.row, title: "Second" } },
		]);
		expect((await res.json()).staged).toBe(1);
	});

	it("P55: refuses all three routes when the server does not offer protection", async () => {
		const s = await protectedSmall();
		flag.on = false;
		try {
			const drop = await call("/me/protection/off/rows", {
				method: "DELETE",
				headers: s.phone.headers,
				idempotent: true,
			});
			for (const res of [
				await stagePage(s.phone, s.rows),
				await turnOff(s.phone, s.rows),
				drop,
			])
				await expectProblem(res, 501, "not_implemented");
		} finally {
			flag.on = true;
		}
	});

	it("P55: refuses a wrong sign-in secret, so a stolen session cannot have the vault deleted", async () => {
		const s = await protectedSmall();
		const vault = await vaultCount(s.userId);
		await stage(s.phone, s.rows);
		await expectProblem(
			await turnOff(s.phone, s.rows, { authKey: "A".repeat(43) }),
			400,
			"wrong_password",
		);
		await stillProtected(s.userId, vault);
	});

	it("P55: refuses to delete a vault with records when no row came back, unless that is said", async () => {
		const s = await protectedSmall();
		const vault = await vaultCount(s.userId);
		const settings = [s.of("User")];
		await stage(s.phone, settings);
		await expectProblem(await turnOff(s.phone, settings), 400, "bad_request");
		await stillProtected(s.userId, vault);
		expect(
			(await turnOff(s.phone, settings, { nothingToRestore: true })).status,
		).toBe(200);
		expect(await vaultCount(s.userId)).toBe(0);
	});

	it("takes no plain row and no commit while protection is off", async () => {
		const { user } = await createTestUser();
		await addKeys(user.id);
		const phone = await newPhone(user.id);
		const rows = await exportAll(phone);
		await expectProblem(await stagePage(phone, rows), 409, "conflict");
		expect(await stagedCount(user.id)).toBe(0);
		await upload(phone, []);
		await expectProblem(await turnOff(phone, rows), 409, "conflict");
	});
});
