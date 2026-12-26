/**
 * What a phone may leave on the server for a turn-off (services/protection/
 * staging.ts), at the real limits: as much as any vault holds and no more,
 * counted also over parts sent at once, and no row that is all JSON structure,
 * which takes the commit many times its length in memory.
 */
import {
	contract,
	STAGED_MAX_BYTES,
	STAGED_MAX_ROWS,
} from "@retrospend/api-contract";
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createUserScopedDb } from "~/server/db";
import { userTransaction } from "~/server/db-tx";
import {
	readStaged,
	requireStagedRoom,
} from "~/server/services/protection/staging";
import { cleanUpKeys } from "~/server/services/protection/switch-test-support";
import { holdLock } from "~/test/locks";
import { endsWithProtectionOff } from "~/test/protected-accounts";
import { adminDb, expectBody } from "../../core/__tests__/harness";
import { stagePage } from "./switch-phone";
import { protectedSmall } from "./switch-small";

endsWithProtectionOff();
vi.setConfig({ testTimeout: 120_000 });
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

type Small = Awaited<ReturnType<typeof protectedSmall>>;
let small: Small;
beforeAll(async () => {
	small = await protectedSmall();
});
const empty = () =>
	adminDb.protectionRestoreRow.deleteMany({
		where: { userId: small.userId },
	});
afterAll(async () => {
	await empty();
	await cleanUpKeys();
});

/** Rows `n` of them that wait already, each `bytes` long as stored. */
const fill = (n: number, bytes: number, tx: typeof adminDb | Tx = adminDb) =>
	tx.$executeRaw`
		INSERT INTO "protection_restore_row" ("id", "userId", "recordKey", "rowText", "expiresAt")
		SELECT gen_random_uuid()::text, ${small.userId}, 'fill-' || gen_random_uuid(),
		       '"' || repeat('x', ${bytes - 2}::int) || '"', now() + interval '1 hour'
		FROM generate_series(1, ${n}::int)`;
type Tx = Parameters<typeof requireStagedRoom>[0];

const send = (...rows: WireRecord[]) => stagePage(small.phone, rows);
const goes = async (res: Response) =>
	void (await expectBody(res, contract.protection.stageRows));
async function isRefused(res: Response, status: number, reason: string) {
	expect(res.status).toBe(status);
	expect(await res.json()).toMatchObject({ reason });
}
const held = () =>
	adminDb.protectionRestoreRow.count({ where: { userId: small.userId } });

/** The settings row of a page, with this in its JSON. */
const page = (settings: unknown): WireRecord =>
	({
		table: "UserPageSetting",
		row: { id: "page-1", userId: small.userId, page: "BUDGET", settings },
	}) as WireRecord;

describe("rows that wait for a turn-off", () => {
	it("are as many as a vault holds: one more is refused, and the same row again is not", async () => {
		await empty();
		await fill(STAGED_MAX_ROWS - 1, 10);
		const [expense, category] = [small.of("Expense"), small.of("Category")];
		await isRefused(await send(expense, category), 409, "rows_full");
		expect(await held()).toBe(STAGED_MAX_ROWS - 1);
		await goes(await send(expense));
		await goes(await send(expense));
		await isRefused(await send(category), 409, "rows_full");
	});

	it("hold no more bytes than a full vault gives back", async () => {
		await empty();
		const part = 4 * 1024 * 1024;
		await fill(Math.floor(STAGED_MAX_BYTES / part) - 1, part);
		// The last one leaves less than an expense needs.
		const [{ left = 0 } = {}] = await adminDb.$queryRaw<{ left: number }[]>`
			SELECT ${STAGED_MAX_BYTES}::float8 - sum(octet_length("rowText"))::float8 AS "left"
			FROM "protection_restore_row" WHERE "userId" = ${small.userId}`;
		await fill(1, left - 100);
		await isRefused(await send(small.of("Expense")), 409, "rows_full");
	});

	it("cannot pass the limit in parts sent at once: the later one counts the earlier", async () => {
		await empty();
		await fill(STAGED_MAX_ROWS - 1, 10);
		const res = await holdLock(
			(tx) => requireStagedRoom(tx, small.userId),
			async (tx) => {
				await fill(1, 10, tx);
			},
			() => send(small.of("Expense")),
		);
		await isRefused(res, 409, "rows_full");
		expect(await held()).toBe(STAGED_MAX_ROWS);
	});

	it("are all read back, each once, over many pages", async () => {
		await empty();
		await fill(2_345, 10);
		await goes(await send(small.of("Expense")));
		const db = createUserScopedDb(small.userId);
		const { records, mark } = await userTransaction(db, small.userId, (tx) =>
			readStaged(tx, small.userId, new Date()),
		);
		expect([records.length, mark.count]).toEqual([2_346, 2_346]);
		expect(records.filter((r) => r.table === "Expense")).toHaveLength(1);
	});
});

describe("a row that is mostly structure", () => {
	it("is refused before it is kept, and one as dense as a closed month is not", async () => {
		await empty();
		for (const flood of [
			Array(2_000).fill({}),
			Array(2_000).fill([]),
			Array(2_000).fill(1),
			{ deep: Array(500).fill([[1], { a: 1 }]) },
		])
			await isRefused(await send(page(flood)), 400, "rows_invalid");
		expect(await held()).toBe(0);
		await goes(
			await send(
				page(
					Array.from({ length: 300 }, (_, i) => ({
						envelopeId: `envelope-${i}`,
						carry: i,
						closed: false,
					})),
				),
			),
		);
		await goes(await send(page({})));
	});

	it("is refused as a page's settings with a key of its own for everything, past a thousand categories", async () => {
		await empty();
		const choices = (n: number) => ({
			version: 1,
			categoryPreferences: Object.fromEntries(
				Array.from({ length: n }, (_, i) => [
					`category-${String(i).padStart(16, "0")}`,
					{ isFlexible: true },
				]),
			),
		});
		await goes(await send(page(choices(1_200))));
		await isRefused(await send(page(choices(1_600))), 400, "rows_invalid");
	});
});
