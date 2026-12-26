/**
 * Turning protection off is refused while plain rows of the account lie beside
 * its vault. No write leaves one while protection is on; a restore that mixes
 * two states can, and then the server cannot tell which side is newer, or
 * whether a plain row is the only copy left. So it deletes neither: protection
 * stays on, and every plain row and every sealed record is still there.
 */
import { randomUUID } from "node:crypto";
import {
	SEALED_TABLES,
	type SealedTable,
} from "@retrospend/api-contract/protection-inventory";
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import { afterAll, expect, it, vi } from "vitest";
import {
	cleanUpKeys,
	setProtection,
} from "~/server/services/protection/switch-test-support";
import { endsWithProtectionOff } from "~/test/protected-accounts";
import { adminDb, fixtureDb } from "../../core/__tests__/harness";
import { stage, turnOff } from "./switch-phone";
import { protectedSmall } from "./switch-small";

endsWithProtectionOff();

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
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
afterAll(cleanUpKeys);

type Small = Awaited<ReturnType<typeof protectedSmall>>;

/** Every plain row, the settings and every sealed record of the account, as they are stored. */
async function held(s: Small) {
	const { userId } = s;
	const bookId = String(s.of("BudgetBook").row.id);
	const plain: Record<string, unknown[]> = {};
	for (const { table, owner } of Object.values<SealedTable>(SEALED_TABLES)) {
		const [column, value] = {
			user: ["userId", userId],
			creator: ["createdById", userId],
			book: ["bookId", bookId],
		}[owner] as [string, string];
		const rows = await adminDb.$queryRawUnsafe<{ row: unknown }[]>(
			`SELECT to_jsonb(t) AS "row" FROM "${table}" t WHERE "${column}" = $1 ORDER BY to_jsonb(t)::text`,
			value,
		);
		if (rows.length > 0) plain[table] = rows.map((r) => r.row);
	}
	return {
		plain,
		user: await adminDb.user.findUniqueOrThrow({
			where: { id: userId },
			select: {
				protectionState: true,
				monthlyIncome: true,
				monthlyIncomeCurrency: true,
				defaultAccounts: true,
			},
		}),
		vault: await adminDb.vaultRecord.findMany({
			where: { userId },
			orderBy: { id: "asc" },
		}),
	};
}

const category = (s: Small, id: string, name: string) =>
	fixtureDb.category.create({
		data: { id, userId: s.userId, name, color: "teal" },
	});
const lunch = (s: Small, id: string) =>
	fixtureDb.expense.create({
		data: {
			id,
			userId: s.userId,
			title: "Lunch",
			amount: "12.50",
			currency: "ARS",
			date: new Date("2026-12-01T12:00:00Z"),
			amountInUSD: "0.01",
			exchangeRate: "1250",
			pricingSource: "manual",
		},
	});
const idOf = (s: Small, table: string) => String(s.of(table).row.id);

it.each<{
	what: string;
	beside: (s: Small) => Promise<unknown>;
	table: string;
	/** What the phone sends back, when not all of the vault. */
	sent?: (s: Small) => WireRecord[];
	nothingToRestore?: true;
}>([
	{
		what: "the same row",
		beside: (s) => category(s, idOf(s, "Category"), "Food"),
		table: "category",
	},
	{
		what: "a row with an id the vault does not have",
		beside: (s) => lunch(s, randomUUID()),
		table: "expense",
	},
	{
		what: "another row with a name the vault has",
		beside: (s) => category(s, randomUUID(), "Food"),
		table: "category",
	},
	{
		what: "the only rows left, when the phone says it has none",
		beside: (s) => lunch(s, randomUUID()),
		table: "expense",
		sent: (s) => [s.of("User")],
		nothingToRestore: true,
	},
	{
		what: "the plain copy of a record the phone lost",
		beside: (s) => lunch(s, idOf(s, "Expense")),
		table: "expense",
		sent: (s) => s.rows.filter((r) => r.table !== "Expense"),
	},
])(
	"refuses beside a plain row, and deletes nothing: $what",
	async ({ beside, table, sent, nothingToRestore }) => {
		const s = await protectedSmall();
		// The guard trigger takes a row only while the state is OFF.
		await setProtection(s.userId, "OFF");
		await beside(s);
		await setProtection(s.userId, "ON");
		const before = await held(s);
		expect(Object.keys(before.plain)).toEqual([table]);
		expect(before.vault.length).toBeGreaterThan(s.rows.length);

		const rows = sent?.(s) ?? s.rows;
		await stage(s.phone, rows);
		const res = await turnOff(s.phone, rows, { nothingToRestore });
		expect([res.status, (await res.json()).reason]).toEqual([
			400,
			"rows_invalid",
		]);
		const after = await held(s);
		expect(after.user.protectionState).toBe("ON");
		expect(after).toEqual(before);
	},
);
