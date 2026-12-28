/**
 * GET /me/protection/rows: what a phone reads to seal an account. The account
 * has a row in every sealed table (seed-rest.ts); what must come out is counted
 * in the database as the owner, by table, never taken from the route.
 */
import { contract } from "@retrospend/api-contract";
import {
	RECORD_MODELS,
	recordSpec,
} from "@retrospend/api-contract/protection-inventory";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "~/server/db";
import { exportRows } from "~/server/services/protection/export";
import {
	type FullAccount,
	fullAccount,
	setProtection,
} from "~/server/services/protection/switch-test-support";
import {
	dropParityRates,
	type RateSeed,
	seedParityRates,
} from "~/test/parity/rates";
import {
	adminDb,
	apiKeyFor,
	asMobile,
	call,
	createTestUser,
	expectBody,
	expectProblem,
	webCookieFor,
} from "../../core/__tests__/harness";
import { givePicture } from "./switch-copies";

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

type Rows = {
	rows: { table: string; row: Record<string, unknown> }[];
	nextCursor: string | null;
};

const PATH = "/me/protection/rows";
let rates: RateSeed;
let account: FullAccount;

beforeAll(async () => {
	rates = await seedParityRates(30);
	account = await fullAccount();
	await givePicture(
		account.ledger.userId,
		account.ledger.accountIds[2] as string,
	);
}, 180_000);

afterAll(async () => {
	await dropParityRates(rates);
});

async function pullAll(headers: Record<string, string>, limit: number) {
	const rows: Rows["rows"] = [];
	let cursor: string | null = null;
	let pages = 0;
	do {
		const query: string = cursor
			? `?limit=${limit}&cursor=${encodeURIComponent(cursor)}`
			: `?limit=${limit}`;
		const page: Rows = await expectBody<Rows>(
			await call(`${PATH}${query}`, { headers }),
			contract.protection.exportRows,
		);
		expect(page.rows.length).toBeLessThanOrEqual(limit);
		rows.push(...page.rows);
		cursor = page.nextCursor;
		pages += 1;
	} while (cursor);
	return { rows, pages };
}

const countBy = (rows: Rows["rows"]) => {
	const out: Record<string, number> = {};
	for (const { table } of rows) out[table] = (out[table] ?? 0) + 1;
	return out;
};

describe("the export of an account", () => {
	it("has every row of every sealed table once, whole, with its text opened", async () => {
		const { userId, bookId } = account.ledger;
		const { rows, pages } = await pullAll(await asMobile(userId), 137);
		expect(pages).toBeGreaterThan(5);
		const counts = countBy(rows);
		// No sealed table is empty, or the test would prove nothing about it.
		expect(Object.keys(counts).sort()).toEqual([...RECORD_MODELS].sort());
		const [stored] = await adminDb.$queryRaw<Record<string, number>[]>`
			SELECT (SELECT count(*)::int FROM "expense" WHERE "userId" = ${userId}) AS "Expense",
			       (SELECT count(*)::int FROM "account_leg" WHERE "userId" = ${userId}) AS "AccountLeg",
			       (SELECT count(*)::int FROM "budget_movement" WHERE "bookId" = ${bookId}) AS "BudgetMovement",
			       (SELECT count(*)::int FROM "budget_row_value" WHERE "bookId" = ${bookId}) AS "BudgetRowValue",
			       (SELECT count(*)::int FROM "month_close" WHERE "bookId" = ${bookId}) AS "MonthClose",
			       (SELECT count(*)::int FROM "split_participant" p JOIN "category" c ON c."id" = p."categoryId" WHERE c."userId" = ${userId}) AS "SplitParticipant",
			       (SELECT count(*)::int FROM "shared_transaction" t JOIN "category" c ON c."id" = t."categoryId" WHERE c."userId" = ${userId}) AS "SharedTransaction"`;
		expect(counts).toMatchObject(stored as object);
		// The profile page background stays on the server.
		expect(
			rows.filter((r) => r.table === "UserPageSetting").map((r) => r.row.page),
		).toEqual(["WEALTH"]);
		const keys = rows.map((r) =>
			JSON.stringify([
				r.table,
				...recordSpec(r.table as never).key.map((k) => r.row[k]),
			]),
		);
		expect(new Set(keys).size).toBe(rows.length);
		const fee = rows.find(
			(r) => r.row.title === "Bank fee, \u00f1and\u00fa \u{1F9FE}",
		);
		expect(fee?.row).toMatchObject({
			description: "line one\nline two",
			amount: "3.1",
			date: "2026-05-05T12:00:00.123Z",
			categoryId: null,
		});
		expect(
			rows.find(
				(r) =>
					r.table === "SplitParticipant" && r.row.id === account.links.shareId,
			),
		).toEqual({
			table: "SplitParticipant",
			row: {
				id: account.links.shareId,
				categoryId: account.ledger.categoryIds[1],
				categorySource: "USER",
			},
		});
		// Own memberships with a choice made, and only those.
		expect(
			rows
				.filter((r) => r.table === "ProjectParticipant")
				.map((r) => r.row.id)
				.sort(),
		).toEqual([account.links.membershipId, account.links.outOfBudgetId].sort());
		expect(rows.find((r) => r.table === "User")?.row).toEqual({
			id: userId,
			monthlyIncome: "2500",
			monthlyIncomeCurrency: "ARS",
			defaultAccounts: {
				ARS: account.ledger.accountIds[0],
				USD: account.ledger.accountIds[1],
			},
		});
	}, 60_000);

	it("never has another person's rows", async () => {
		const { rows } = await pullAll(await asMobile(account.ledger.userId), 1000);
		const text = JSON.stringify(rows);
		expect(text).not.toContain(account.ledger.bobCategory);
		expect(text).not.toContain("Bob's");
		const { user } = await createTestUser();
		const empty = await pullAll(await asMobile(user.id), 1000);
		expect(empty.rows.map((r) => r.table)).toEqual(["User"]);
	});

	it("cuts a page by size too, and goes on where it stopped", async () => {
		const { userId } = account.ledger;
		const seen: string[] = [];
		let cursor: string | undefined;
		for (let i = 0; i < 40; i++) {
			const page = await exportRows(db, userId, { limit: 1000, cursor }, 3_000);
			expect(page.rows.length).toBeLessThan(40);
			seen.push(...page.rows.map((r) => String(r.row.id)));
			cursor = page.nextCursor ?? undefined;
		}
		expect(new Set(seen).size).toBe(seen.length);
	});
});

describe("who may read it", () => {
	it("is for the phone app's session only: an API key and a web cookie are refused", async () => {
		const { userId } = account.ledger;
		const key = await apiKeyFor(userId, [
			"read",
			"write:expenses",
			"write:money",
			"write:settings",
		]);
		await expectProblem(
			await call(PATH, { headers: { "x-api-key": key } }),
			403,
			"missing_scope",
		);
		await expectProblem(
			await call(PATH, { headers: await webCookieFor(userId) }),
			403,
			"missing_scope",
		);
		const phone = await call(PATH, { headers: await asMobile(userId) });
		expect(phone.status).toBe(200);
	});

	it("is refused once protection is on, and when the server does not offer it", async () => {
		const { user } = await createTestUser();
		const headers = await asMobile(user.id);
		await setProtection(user.id, "ON");
		await expectProblem(
			await call(PATH, { headers }),
			403,
			"protected_account",
		);
		await setProtection(user.id, "OFF");
		flag.on = false;
		try {
			await expectProblem(
				await call(PATH, { headers }),
				501,
				"not_implemented",
			);
		} finally {
			flag.on = true;
		}
	});

	it("refuses a cursor it did not make", async () => {
		const { user } = await createTestUser();
		const headers = await asMobile(user.id);
		for (const cursor of [
			"x",
			Buffer.from(JSON.stringify({ m: "Session", k: ["a"] })).toString(
				"base64url",
			),
		])
			await expectProblem(
				await call(`${PATH}?cursor=${cursor}`, { headers }),
				400,
				"bad_request",
			);
	});
});
