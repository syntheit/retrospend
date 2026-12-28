/**
 * On and off again for an account with awkward rows: every table of the
 * database that has a primary key is read before and after, whole, as text,
 * and compared column by column. What may differ is listed here, table by
 * table, with its reason; anything else fails.
 *
 * P41: every row comes back. P53: so does every link from a shared cost to the
 * person's own categories and envelopes, also where no route would let them
 * file it today. The known exceptions, all of them:
 * - an uploaded account picture is encoded again and gets a new path;
 * - a favorite whose public rate is gone is left out (turn-off.pg.test.ts);
 * - the history of shared costs loses the ids of the person's categories and
 *   envelopes for good (services/protection/audit-ids.ts);
 * - somebody else's expense in no project, filed under a category of the
 *   person's who is no longer on its split, loses that category: they cannot
 *   read the expense, so it is neither sealed nor recorded. No figure of theirs
 *   counts it, but it has no category if they are added again.
 */
import { randomUUID } from "node:crypto";
import {
	SEALED_MODELS,
	SEALED_TABLES,
	type SealedTable,
} from "@retrospend/api-contract/protection-inventory";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { isSealedField } from "~/server/crypto/field-crypto";
import { createUserScopedDb } from "~/server/db";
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
import { fixtureNameIndex, sealedSuite } from "~/test/pg-harness";
import type { ProjectRole } from "~prisma";
import { adminDb, call, fixtureDb } from "../../core/__tests__/harness";
import { givePicture } from "./switch-copies";
import {
	newPhone,
	openVault,
	type Phone,
	protect,
	stage,
	turnOff,
} from "./switch-phone";

vi.setConfig({ testTimeout: 240_000, hookTimeout: 240_000 });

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

/** What a round trip changes, by table: the columns, or every row. */
const CHANGES: Readonly<Record<string, { why: string; columns?: string[] }>> = {
	asset_account: {
		why: "an uploaded picture is stored under a new path",
		columns: ["iconValue"],
	},
	budget_book: {
		why: "a book's name is text the first one never sealed: its default (sealed-sweep.ts). `opened` compares it",
		columns: sealedSuite ? ["name"] : [],
	},
	user: { why: "the settings were written twice", columns: ["updatedAt"] },
	session: { why: "every other session is ended" },
	protection_receipt: { why: "the turn-off leaves one" },
	event_log: { why: "one entry for each switch" },
	idempotency_key: {
		why: "stored answers are dropped, new requests add theirs",
	},
	api_rate_limit: { why: "counters of the requests made" },
	sync_change: { why: "a device hears of every row that went and came back" },
	budget_dirty: { why: "the budget is computed again from the start" },
	api_event: { why: "personal events are dropped" },
	pending_statistics: {
		why: "each turn-on leaves one until its ANALYZE ran, in the background: this one's and an earlier test's",
	},
};

type Cells = Record<string, string | null>;
type Dump = Map<string, Map<string, Cells>>;

/** Every public table with a primary key, whole, each cell as Postgres prints it. */
async function dumpDatabase(): Promise<Dump> {
	const tables = await adminDb.$queryRaw<
		{ name: string; key: string[]; columns: string[] }[]
	>`
		SELECT c.relname::text AS name,
		       (SELECT array_agg(a.attname::text ORDER BY a.attname) FROM pg_attribute a
		         WHERE a.attrelid = c.oid AND a.attnum = ANY(i.indkey)) AS key,
		       (SELECT array_agg(a.attname::text ORDER BY a.attnum) FROM pg_attribute a
		         WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns
		FROM pg_class c JOIN pg_index i ON i.indrelid = c.oid AND i.indisprimary
		WHERE c.relkind = 'r' AND c.relnamespace = 'public'::regnamespace ORDER BY 1`;
	const out: Dump = new Map();
	for (const { name, key, columns } of tables) {
		const cells = columns.map((c) => `"${c}"::text`).join(", ");
		const rows = await adminDb.$queryRawUnsafe<{ cells: (string | null)[] }[]>(
			`SELECT ARRAY[${cells}] AS cells FROM public."${name}"`,
		);
		out.set(
			name,
			new Map(
				rows.map((r) => {
					const row = Object.fromEntries(
						columns.map((c, i) => [c, r.cells[i] ?? null]),
					);
					return [key.map((k) => row[k]).join("|"), row];
				}),
			),
		);
	}
	return out;
}

/** Text sealed at rest is sealed anew: its opened value is compared by `opened`. */
const same = (a: string | null | undefined, b: string | null | undefined) =>
	a === b || (!!a && !!b && isSealedField(a) && isSealedField(b));

/** Every difference that is not listed, as `table key.column: was => is`. */
function differences(was: Dump, is: Dump): string[] {
	const out: string[] = [];
	for (const [table, before] of was) {
		const listed = CHANGES[table];
		if (listed && !listed.columns) continue;
		const after = is.get(table) as Map<string, Cells>;
		for (const [key, row] of before) {
			const now = after.get(key);
			if (!now) out.push(`${table} ${key}: gone`);
			else
				for (const [column, value] of Object.entries(row))
					if (!same(value, now[column]) && !listed?.columns?.includes(column))
						out.push(
							`${table} ${key}.${column}: ${value?.slice(0, 60)} => ${now[column]?.slice(0, 60)}`,
						);
		}
		for (const key of after.keys())
			if (!before.has(key)) out.push(`${table} ${key}: new`);
	}
	return out;
}

/** The account's sealed rows as their owner reads them, text opened. */
async function opened(userId: string, bookId: string) {
	const db = createUserScopedDb(userId) as unknown as Record<
		string,
		{ findMany(args: object): Promise<Record<string, unknown>[]> }
	>;
	const out: Record<string, unknown> = {};
	for (const model of SEALED_MODELS) {
		const spec: SealedTable = SEALED_TABLES[model];
		const rows = await db[
			model.charAt(0).toLowerCase() + model.slice(1)
		]?.findMany({
			where: { user: { userId }, creator: { id: bookId }, book: { bookId } }[
				spec.owner
			],
			orderBy: spec.key.map((column) => ({ [column]: "asc" })),
		});
		out[model] = rows?.map((r) =>
			r.iconKind === "IMAGE" ? { ...r, iconValue: null } : r,
		);
	}
	return out;
}

const TEXTS = [
	"",
	" ",
	"  edges  ",
	"\u{1F468}\u200D\u{1F469}\u200D\u{1F467} \u{1F1E6}\u{1F1F7}",
	"\u2028\u2029\uFEFF",
	"e\u0301 and \u00e9",
	"'\"\\ <b>&amp; $1 %s",
	"\u202Ertl \u05d0",
	"null",
	"\t\r\n",
	"x".repeat(900),
	"plain",
];
const DATES = [
	"0001-01-01T00:00:00.000Z",
	"0099-12-31T23:59:59.999Z",
	"1582-10-10T00:00:00.000Z",
	"1899-12-31T23:59:59.999Z",
	"1969-12-31T23:59:59.999Z",
	"1970-01-01T00:00:00.000Z",
	"2009-03-15T02:59:59.999Z",
	"2026-02-28T23:59:59.999Z",
	"2026-10-31T02:59:59.001Z",
	"2028-02-29T12:00:00.500Z",
	"9999-12-31T23:59:59.999Z",
	"2026-12-24T03:00:00.000Z",
].map((d) => new Date(d));
const pick = <T>(list: readonly T[], i: number) => list[i % list.length] as T;

/** Rows at the edges of what each column holds. */
async function seedAwkward({ ledger }: FullAccount) {
	const { userId, bookId, categoryIds, accountIds } = ledger;
	for (const [i, text] of TEXTS.entries())
		await fixtureDb.expense.create({
			data: {
				id: `awkward-${i}-${randomUUID()}`,
				userId,
				title: text,
				description: text,
				location: text,
				currency: "ARS",
				pricingSource: "manual",
				amount: pick(["99999999999.99999999", "0.00000001", "1.10000000"], i),
				amountInUSD: pick(["9999999999.99", "-9999999999.99", "0.00"], i),
				exchangeRate: pick(["999999999999.999999", "0.000001"], i),
				date: pick(DATES, i),
				createdAt: pick(DATES, i + 3),
				updatedAt: pick(DATES, i + 5),
				rateType: "custom",
				homeCurrency: "ARS",
				homeRate: "9999999999999999.999999999999",
				homeAmount: "99999999999.99999999",
				categoryId: i % 2 ? categoryIds[0] : null,
				planBatchId: "",
				importFingerprint: "",
			},
		});
	for (const [i, name] of ["Food", "food", "FOOD", "\u{1F355}"].entries())
		await fixtureDb.category.create({
			data: {
				userId,
				name: `${name} awk`,
				nameIndex: await fixtureNameIndex(userId, `${name} awk`),
				color: "teal",
				icon: i ? null : "",
				version: 2147483647 - i,
			},
		});
	const closed = await fixtureDb.assetAccount.create({
		data: {
			userId,
			name: "",
			type: "CASH",
			currency: "ARS",
			balance: "-99999999999.99999999",
			countedUnits: "0.00000001",
			closedAt: new Date("1999-01-01T00:00:00.007Z"),
			iconKind: "GLYPH",
			iconValue: "",
			version: 9,
			dueDate: 31,
			interestRate: "999.999999",
			minimumPayment: "0",
		},
	});
	await adminDb.assetSnapshot.create({
		data: {
			accountId: closed.id,
			userId,
			date: new Date("1990-01-01T00:00:00Z"),
			balance: "0.00000001",
			balanceInUSD: "9999999999.99",
		},
	});
	await adminDb.budgetRowValue.createMany({
		data: [
			{
				bookId,
				key: "\u{1F9FE}|k",
				minor: 9223372036854775807n,
				rateDate: new Date("1970-01-01"),
			},
			{ bookId, key: "negative", minor: -9223372036854775808n },
		],
	});
	await fixtureDb.recurringTemplate.create({
		data: {
			userId,
			name: "off",
			amount: "0.00000001",
			currency: "ARS",
			frequency: "MONTHLY",
			nextDueDate: new Date("2020-02-29T03:00:00Z"),
			anchorDay: 31,
			isActive: false,
			websiteUrl: "",
			paymentSource: "",
		},
	});
	await adminDb.userPageSetting.updateMany({
		where: { userId, page: "WEALTH" },
		data: {
			settings: {
				a: null,
				b: [],
				c: {},
				d: 0.1,
				f: 1e21,
				"": "",
				é: "\u{1F600}",
			},
		},
	});
	await adminDb.envelope.create({
		data: {
			bookId,
			name: sealedSuite ? "Archived" : "",
			sortOrder: -1,
			archivedAt: new Date("2025-01-01T00:00:00.001Z"),
			limitUndo: { a: null },
		},
	});
	await givePicture(userId, accountIds[2] as string);
}

/** Shared expenses the person filed and may no longer file: their ids by what happened since. */
async function seedPastLinks({ ledger }: FullAccount) {
	const { userId, bobId, categoryIds } = ledger;
	const category = categoryIds[0] as string;
	const project = async (role: ProjectRole | null) =>
		(
			await fixtureDb.project.create({
				data: {
					name: String(role),
					createdById: bobId,
					participants: {
						create: [
							{ participantId: bobId, role: "ORGANIZER" as const },
							...(role ? [{ participantId: userId, role }] : []),
						].map((p) => ({ ...p, participantType: "user" as const })),
					},
				},
				select: { id: true },
			})
		).id;
	const filed = async (
		projectId: string | null,
		createdById: string,
		people: string[],
	) =>
		(
			await fixtureDb.sharedTransaction.create({
				data: {
					description: "Dinner",
					amount: 40000,
					currency: "ARS",
					date: new Date("2026-10-01T12:00:00Z"),
					projectId,
					categoryId: category,
					paidByType: "user",
					paidById: createdById,
					createdByType: "user",
					createdById,
					splitParticipants: {
						create: people.map((participantId) => ({
							participantType: "user" as const,
							participantId,
							shareAmount: 40000 / people.length,
							verificationStatus: "ACCEPTED" as const,
						})),
					},
				},
				select: { id: true },
			})
		).id;
	const both = [userId, bobId];
	const ids: Record<string, string> = {
		"my own, a viewer now": await filed(await project("VIEWER"), userId, both),
		"my own, removed from the project": await filed(
			await project(null),
			userId,
			both,
		),
		"Bob's, a viewer now": await filed(await project("VIEWER"), bobId, both),
		"Bob's, a contributor now": await filed(
			await project("CONTRIBUTOR"),
			bobId,
			both,
		),
		"Bob's, off the split now": await filed(await project("EDITOR"), bobId, [
			bobId,
		]),
		"Bob's, in no project": await filed(null, bobId, both),
	};
	// A share filed under a category that was turned into an income one since.
	const income = await fixtureDb.category.create({
		data: {
			userId,
			name: "Was an expense",
			nameIndex: await fixtureNameIndex(userId, "Was an expense"),
			color: "teal",
			kind: "INCOME",
		},
	});
	await adminDb.splitParticipant.updateMany({
		where: {
			transactionId: ids["Bob's, in no project"],
			participantId: userId,
		},
		data: { categoryId: income.id, categorySource: "USER" },
	});
	// Bob's share under the person's category, which no route does today: a
	// category goes with its rows wherever it is, so it must come back there too.
	await adminDb.splitParticipant.updateMany({
		where: { transactionId: ids["Bob's, a viewer now"], participantId: bobId },
		data: { categoryId: category, categorySource: "USER" },
	});
	return ids;
}

let rates: RateSeed;
beforeAll(async () => {
	rates = await seedParityRates(30);
});
afterAll(async () => {
	await dropParityRates(rates);
	await cleanUpKeys();
	// One is made in the year 9999: plain text later than any epoch (verify-sealing).
	await adminDb.expense.deleteMany({
		where: { id: { startsWith: "awkward-" } },
	});
});

describe("an awkward account", () => {
	let account: FullAccount;
	let past: Record<string, string>;
	let phone: Phone;
	let before: Dump;
	let on: Dump;
	let after: Dump;
	let openedBefore: unknown;
	let openedAfter: unknown;

	beforeAll(async () => {
		account = await fullAccount(77);
		await seedAwkward(account);
		past = await seedPastLinks(account);
		const { userId, bookId } = account.ledger;
		await addKeys(userId);
		phone = await newPhone(userId);
		before = await dumpDatabase();
		openedBefore = await opened(userId, bookId);
		await protect(phone);
		on = await dumpDatabase();
		const rows = await openVault(phone);
		await stage(phone, rows);
		const res = await turnOff(phone, rows);
		expect(res.status, await res.text()).toBe(200);
		after = await dumpDatabase();
		openedAfter = await opened(userId, bookId);
	});

	it("P41: brings back every cell of every table", () => {
		expect(before.size).toBeGreaterThan(70);
		expect(differences(before, after)).toEqual([]);
		expect(openedAfter).toEqual(openedBefore);
	});

	it("P53: gives back every link, also on rows the person may no longer file themselves", () => {
		const categoryOf = (dump: Dump, id: string) =>
			dump.get("shared_transaction")?.get(id)?.categoryId;
		for (const [what, id] of Object.entries(past)) {
			expect(categoryOf(before, id), what).toBeTruthy();
			expect(categoryOf(on, id), what).toBeNull();
			expect(categoryOf(after, id), what).toBe(categoryOf(before, id));
		}
	});

	it("keeps which rows were linked while protection is on, by id only, and forgets it after", () => {
		// Other files of the run leave protected accounts of their own.
		const linksIn = (dump: Dump) =>
			[...(dump.get("protection_shared_link")?.values() ?? [])].filter(
				(l) => l.userId === account.ledger.userId,
			);
		const links = linksIn(on);
		expect(links.filter((l) => l.entity === "SharedTransaction").length).toBe(
			[...(before.get("shared_transaction")?.values() ?? [])].filter((r) =>
				(account.ledger.categoryIds as readonly (string | null)[]).includes(
					r.categoryId ?? null,
				),
			).length,
		);
		expect(Object.keys(links[0] ?? {}).sort()).toEqual([
			"entity",
			"rowId",
			"userId",
		]);
		const mine = new Set([
			...account.ledger.categoryIds,
			...account.ledger.envelopeIds,
		]);
		// Nothing readable names a category or an envelope of theirs meanwhile.
		const named = [...on].flatMap(([table, rows]) =>
			[...rows.values()].flatMap((row) =>
				Object.entries(row).flatMap(([column, value]) =>
					value &&
					table !== "sync_change" &&
					[...mine].some((id) => value.includes(id))
						? [`${table}.${column}`]
						: [],
				),
			),
		);
		expect([...new Set(named)]).toEqual([]);
		expect(linksIn(after)).toEqual([]);
	});
});

describe("P53: a link the person changed while protected", () => {
	it("P53: follows the same rule: taken where the row was linked or may be filed, passed over elsewhere", async () => {
		const account = await fullAccount(78);
		const past = await seedPastLinks(account);
		const { userId, bobId, categoryIds, bobCategory } = account.ledger;
		const [was = "", now = ""] = categoryIds;
		// Never linked, and not theirs to file: Bob's, in no project.
		const never = await fixtureDb.sharedTransaction.create({
			data: {
				description: "Bob's",
				amount: 10,
				currency: "ARS",
				date: new Date("2026-10-01T12:00:00Z"),
				paidByType: "user",
				paidById: bobId,
				createdByType: "user",
				createdById: bobId,
				splitParticipants: {
					create: {
						participantType: "user",
						participantId: userId,
						shareAmount: 5,
					},
				},
			},
			select: { id: true },
		});
		await addKeys(userId);
		const phone = await newPhone(userId);
		const rows = await protect(phone);
		const moved = past["my own, a viewer now"] as string;
		const taken = past["Bob's, a viewer now"] as string;
		// Bob files his own expense himself meanwhile: his choice stays.
		await adminDb.sharedTransaction.update({
			where: { id: taken },
			data: { categoryId: bobCategory },
			select: { id: true },
		});
		const sent = rows
			.map((r) =>
				r.table === "SharedTransaction" && r.row.id === moved
					? { ...r, row: { ...r.row, categoryId: now } }
					: r,
			)
			.concat({
				table: "SharedTransaction",
				row: { id: never.id, categoryId: was },
			});
		await stage(phone, sent);
		expect((await turnOff(phone, sent)).status).toBe(200);
		const categoryOf = async (id: string) =>
			(
				await adminDb.sharedTransaction.findUniqueOrThrow({
					where: { id },
					select: { categoryId: true },
				})
			).categoryId;
		expect(await categoryOf(moved)).toBe(now);
		expect(await categoryOf(taken)).toBe(bobCategory);
		expect(await categoryOf(never.id)).toBeNull();
	});
});

describe("P41: the budget of someone who is a viewer now", () => {
	it("P41: counts their share in the same envelope after on and off", async () => {
		const { ledger } = await fullAccount(79);
		const { userId, bobId, categoryIds } = ledger;
		await addKeys(userId);
		const project = await fixtureDb.project.create({
			data: {
				name: "old trip",
				createdById: bobId,
				participants: {
					create: [
						{
							participantType: "user",
							participantId: bobId,
							role: "ORGANIZER",
						},
						{ participantType: "user", participantId: userId, role: "VIEWER" },
					],
				},
			},
		});
		const phone = await newPhone(userId);
		const month = async () => {
			// Read twice: the first read closes months and freezes values.
			await call("/budget/month", { headers: phone.headers });
			const res = await call("/budget/month", { headers: phone.headers });
			expect(res.status).toBe(200);
			return res.json();
		};
		const without = await month();
		await fixtureDb.sharedTransaction.create({
			data: {
				description: "Hotel",
				amount: 80000,
				currency: "ARS",
				date: new Date(),
				projectId: project.id,
				categoryId: categoryIds[0],
				paidByType: "user",
				paidById: userId,
				createdByType: "user",
				createdById: userId,
				splitParticipants: {
					create: [userId, bobId].map((participantId) => ({
						participantType: "user" as const,
						participantId,
						shareAmount: 40000,
						verificationStatus: "ACCEPTED" as const,
					})),
				},
			},
		});
		const before = await month();
		// The hotel is in the figures, so losing it would show.
		expect(before).not.toEqual(without);
		const rows = await protect(phone);
		await stage(phone, rows);
		expect((await turnOff(phone, rows)).status).toBe(200);
		expect(await month()).toEqual(before);
	});
});

describe("the link that does not come back", () => {
	it("is of an expense the person can no longer read: not sealed, not recorded, and without its category after", async () => {
		const { ledger } = await fullAccount(80);
		const { userId, bobId, categoryIds } = ledger;
		const { id } = await fixtureDb.sharedTransaction.create({
			data: {
				description: "Bob's alone now",
				amount: 10,
				currency: "ARS",
				date: new Date("2026-10-01T12:00:00Z"),
				categoryId: categoryIds[0],
				paidByType: "user",
				paidById: bobId,
				createdByType: "user",
				createdById: bobId,
				splitParticipants: {
					create: {
						participantType: "user",
						participantId: bobId,
						shareAmount: 10,
					},
				},
			},
			select: { id: true },
		});
		await addKeys(userId);
		const phone = await newPhone(userId);
		const rows = await protect(phone);
		expect(rows.some((r) => r.row.id === id)).toBe(false);
		expect(
			await adminDb.protectionSharedLink.count({ where: { rowId: id } }),
		).toBe(0);
		await stage(phone, rows);
		expect((await turnOff(phone, rows)).status).toBe(200);
		const after = await adminDb.sharedTransaction.findUniqueOrThrow({
			where: { id },
			select: { categoryId: true },
		});
		expect(after.categoryId).toBeNull();
	});
});
