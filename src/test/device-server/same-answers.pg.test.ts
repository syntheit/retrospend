/**
 * The phone's client answers as the API does: the same calls over the same
 * rows, once through /api/v1 on Postgres and once through the local router and
 * the bundle, compared as a screen gets them (the value, or the thrown error's
 * code, status, message and body). Every personal route is held to the server
 * by src/test/device-db/parity.pg.test.ts; this is about the way in and out.
 */
import { randomBytes, randomUUID } from "node:crypto";
import {
	createRetrospendClient,
	type RetrospendClient,
} from "@retrospend/api-client";
import { parseDateOnlyIn } from "@retrospend/domain/time-zone";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { handleV1Request } from "~/server/api/v1/handler";
import { createUserScopedDb } from "~/server/db";
import { userTransaction } from "~/server/db-tx";
import { CsvService } from "~/server/services/csv.service";
import schema from "../../../packages/device-db/src/model-schema.json";
import { bundle } from "../../../packages/device-server/build";
import {
	type FullRow,
	protectedClient,
} from "../../../packages/device-server/src";
import { memoryStore } from "../../../packages/device-server/test/memory-store";
import { loadOnPhone } from "../../../packages/device-server/test/phone";
import { P13_PROFILES, seedLedger, seedRates } from "../device-ledger";
import { adminDb, createTestUser, fixtureDb } from "../pg-harness";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

const NOW = "2026-10-15T15:00:00.000Z";
const ZONE = "America/Argentina/Buenos_Aires";
const PROFILE = P13_PROFILES["ARS home, alias zone, official default"];

let server: RetrospendClient;
let phone: RetrospendClient;
let person: string;
let device: ReturnType<typeof loadOnPhone>["bundle"];
/** Runs one route on the phone's rows, in this zone, and reads its database after. */
let onPhone: (zone: string, input: unknown) => Promise<Part[]>;
interface Part {
	date: Date;
	amount: { toFixed(places: number): string };
	amountInUSD: { toFixed(places: number): string } | null;
}

/** Every row the person can see, as the export route will send it. */
async function rowsOf(userId: string): Promise<FullRow[]> {
	const rows: FullRow[] = [];
	type Models = Record<string, { findMany(): Promise<FullRow["row"][]> }>;
	const read = (client: unknown, table: string) =>
		(client as Models)[
			(table[0] as string).toLowerCase() + table.slice(1)
		]?.findMany() ?? Promise.resolve([]);
	for (const table of Object.keys(schema)) {
		// The app role reads only some columns of a user, and rates are everyone's.
		const found = await (table === "User" || table === "ExchangeRate"
			? read(adminDb, table)
			: userTransaction(adminDb, userId, (tx) => read(tx, table))
		).catch((error: Error) => {
			// A table the app role has no grant on holds nothing of a person's.
			if (/permission denied|denied access/i.test(error.message)) return [];
			throw error;
		});
		for (const row of found)
			rows.push({
				table,
				id: String(row.id),
				row: JSON.parse(
					JSON.stringify(row, (_key, value) =>
						typeof value === "bigint" ? value.toString() : value,
					),
				),
			});
	}
	return rows;
}

/** The API as this person's phone calls it. */
async function apiOf(userId: string): Promise<RetrospendClient> {
	const token = randomBytes(24).toString("hex");
	await adminDb.session.create({
		data: {
			id: randomUUID(),
			token,
			userId,
			expiresAt: new Date(Date.now() + 86_400_000),
			scopes: "read write:expenses write:money write:settings",
			clientId: "retrospend-mobile",
		},
	});
	return createRetrospendClient({
		baseUrl: "http://localhost:1997",
		authHeaders: () => ({
			authorization: `Bearer ${token}`,
			"x-timezone": ZONE,
		}),
		fetch: (input, init) => handleV1Request(new Request(input, init)),
	});
}

beforeAll(async () => {
	vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
	await seedRates();
	if (!PROFILE) throw new Error("No such profile");
	const { userId } = await seedLedger(PROFILE, new Date(NOW));
	server = await apiOf(userId);
	device = loadOnPhone(await bundle()).bundle;
	person = userId;
	const rows = await rowsOf(userId);
	onPhone = async (timeZone, input) => {
		const db = device.createDeviceDb();
		db.load(rows);
		const outcome = await device.handlers.run(db, {
			route: ["expenses", "create"],
			input,
			at: NOW,
			seed: "seed",
			userId,
			timeZone,
		});
		expect(outcome).toMatchObject({ ok: true });
		const { expense } = db.client as {
			expense: { findMany(args: object): Promise<Part[]> };
		};
		return expense.findMany({
			where: { parent: { title: "Course" } },
			orderBy: { date: "asc" },
		});
	};
	let made = 0;
	phone = protectedClient(
		server,
		memoryStore(device, { userId, timeZone: ZONE, now: NOW }, rows),
		{
			key: () => `key-${++made}`,
			seed: async () => `seed-${made}`,
			now: () => new Date(NOW),
		},
	);
}, 120_000);
afterAll(() => {
	vi.useRealTimers();
});

/** An answer as a screen gets it. An undo token is signed with each side's own secret. */
async function seen(call: Promise<unknown>): Promise<unknown> {
	try {
		return JSON.parse(
			JSON.stringify(await call, (key, value) =>
				key === "undo" ? typeof value : value,
			),
		);
	} catch (thrown) {
		const { name, code, status, message, data } = thrown as Record<
			string,
			unknown
		>;
		return { thrown: { name, code, status, message, data } };
	}
}
type Ask = (api: RetrospendClient) => Promise<unknown>;
const both = async (ask: Ask) => [
	await seen(ask(server)),
	await seen(ask(phone)),
];

const ID = randomUUID();
const EXPENSE = {
	id: ID,
	title: "Bread",
	amount: "1500.5",
	currency: "ARS",
	date: "2026-10-14",
};

describe("the phone's client and the API", () => {
	it.each<[string, Ask]>([
		["a list", (api) => api.expenses.list({ limit: 50 })],
		["a figure", (api) => api.figures.glance()],
		["the accounts", (api) => api.accounts.list({})],
		["a preview", (api) => api.expenses.previewCreate(EXPENSE)],
		["a write", (api) => api.expenses.create(EXPENSE)],
		["the row it wrote", (api) => api.expenses.get({ id: ID })],
	])("give the same answer: %s", async (_name, ask) => {
		const [api, local] = await both(ask);
		expect(api).not.toHaveProperty("thrown");
		expect(local).toEqual(api);
	});

	it.each<[string, string, Ask]>([
		[
			"validation_failed",
			"fields missing",
			(api) => api.expenses.create({ title: "x" } as never),
		],
		[
			"validation_failed",
			"a field of the wrong shape",
			(api) => api.expenses.create({ ...EXPENSE, amount: "a lot" }),
		],
		["not_found", "no such row", (api) => api.expenses.get({ id: "nope" })],
		["id_taken", "an id used twice", (api) => api.expenses.create(EXPENSE)],
		[
			"missing_rate",
			"a currency with no rate",
			(api) =>
				api.expenses.create({ ...EXPENSE, id: randomUUID(), currency: "XAF" }),
		],
		[
			"expense_changed",
			"an edit of an older row",
			(api) =>
				api.expenses.update({
					...EXPENSE,
					expectedUpdatedAt: "2026-01-01T00:00:00.000Z",
				} as never),
		],
		[
			"bad_request",
			"a forged undo token",
			(api) => api.expenses.undo({ token: `e30.${"0".repeat(64)}` }),
		],
		[
			"bad_request",
			"a cursor that is not one",
			(api) => api.expenses.list({ limit: 5, cursor: "nonsense" }),
		],
	])("throw the same %s: %s", async (code, _name, ask) => {
		const [api, local] = await both(ask);
		expect(api).toMatchObject({ thrown: { code } });
		expect(local).toEqual(api);
	});
});

/**
 * A file is imported by the server before protection, a spread expense written
 * by the phone after: both step the months in the person's zone. By hand, USD
 * 100.00 over 3 is 33.34 + 33.33 + 33.33. In New York midnight is 04:00Z until
 * November 1 at 02:00 and 05:00Z after; in Tokyo it is 15:00Z the day before,
 * so the 1st read in UTC would be another day of another month.
 */
describe("a spread expense", () => {
	it.each([
		[
			"America/New_York",
			"2026-10-01",
			["2026-10-01T04", "2026-11-01T04", "2026-12-01T05"],
		],
		[
			"Asia/Tokyo",
			"2026-03-01",
			["2026-02-28T15", "2026-03-31T15", "2026-04-30T15"],
		],
	])(
		"has the same parts from the server's import and on the phone, in %s",
		async (zone, day, days) => {
			const seen = (parts: Part[]) =>
				parts.map((part) => [
					part.date.toISOString().slice(0, 13),
					part.amount.toFixed(2),
					part.amountInUSD?.toFixed(2),
				]);
			const byHand = days.map((at, i) => {
				const amount = i === 0 ? "33.34" : "33.33";
				return [at, amount, amount];
			});
			await new CsvService(createUserScopedDb(person)).importExpensesFromRows(
				person,
				[
					{
						title: "Course",
						amount: 100,
						currency: "USD",
						date: parseDateOnlyIn(day, zone),
						isAmortized: true,
						amortizeDuration: 3,
					},
				],
				{ timeZone: zone },
			);
			const parent = await fixtureDb.expense.findFirstOrThrow({
				where: {
					userId: person,
					isAmortizedParent: true,
					date: parseDateOnlyIn(day, zone),
				},
			});
			const imported = await adminDb.expense.findMany({
				where: { parentId: parent.id },
				orderBy: { date: "asc" },
			});
			expect(seen(imported)).toEqual(byHand);
			expect(
				seen(
					await onPhone(zone, {
						title: "Course",
						amount: "100",
						currency: "USD",
						date: day,
						amortizeOver: 3,
					}),
				),
			).toEqual(byHand);
		},
	);
});

/**
 * A budget move kept after a restore is written without its route, so the phone
 * asks `checkMove` first. ARS 300.00 is in Food this month, and 50.00 more was
 * put there for November, which starts with 350.00 of which only the 50.00 can
 * go back.
 */
describe("a budget move that is kept", () => {
	type Move = {
		month: number;
		from: string | null;
		to: string | null;
		amount: string;
		kind: "MOVE" | "COVER" | "UNASSIGN";
	};
	const [LAST, NOW_MONTH, NEXT, LATER] = [202609, 202610, 202611, 202612];
	const ids: Record<string, string> = { nobodys: randomUUID() };
	let api: RetrospendClient;
	let userId: string;
	let rows: FullRow[];

	beforeAll(async () => {
		userId = (await createTestUser()).user.id;
		await adminDb.user.update({
			where: { id: userId },
			data: { homeCurrency: "ARS", defaultCurrency: "ARS", timeZone: ZONE },
		});
		api = await apiOf(userId);
		const envelope = (key: string, isDefault = false) => ({
			key,
			name: key,
			groupKey: "g",
			kind: "MONTHLY" as const,
			isDefault,
		});
		await api.budget.setup({
			style: "EVERY_DOLLAR",
			currency: "ARS",
			startingMoney: "1000",
			groups: [{ key: "g", name: "All", role: null }],
			envelopes: [envelope("food"), envelope("old"), envelope("rest", true)],
		} as never);
		for (const { id, name } of await adminDb.envelope.findMany({
			where: { book: { createdById: userId } },
		}))
			ids[name] = id;
		await adminDb.envelope.update({
			where: { id: ids.old },
			data: { archivedAt: new Date() },
		});
		for (const [month, amount] of [
			[NOW_MONTH, "300"],
			[NEXT, "50"],
		])
			await api.budget.assign({
				batchId: randomUUID(),
				month,
				mode: "add",
				items: [{ id: randomUUID(), envelopeId: ids.food, amount }],
			} as never);
		rows = await rowsOf(userId);
	});

	const OVER = "not_enough_left";
	it.each<[string, Move, string | null]>([
		["all an envelope holds", move(NOW_MONTH, "food", "rest", "300"), null],
		["a cent more", move(NOW_MONTH, "food", "rest", "300.01"), OVER],
		["all of it taken back", move(NOW_MONTH, "food", null, "300"), null],
		["a cent more back", move(NOW_MONTH, "food", null, "300.01"), OVER],
		["a cover from an empty one", cover("rest", "food", "1"), OVER],
		["a cover from the pool", cover(null, "food", "5000"), null],
		["what next month was given", move(NEXT, "food", null, "50"), null],
		["what it carries over", move(NEXT, "food", null, "50.01"), OVER],
		["a closed month", move(LAST, "food", "rest", "1"), "month_closed"],
		["a month too far", move(LATER, "food", "rest", "1"), "invalid"],
		["an archived envelope", move(NOW_MONTH, "food", "old", "1"), "invalid"],
		["no such envelope", move(NOW_MONTH, "food", "nobodys", "1"), "not_found"],
		["one place twice", move(NOW_MONTH, "food", "food", "1"), "invalid"],
	])(
		"is refused on the phone when the server refuses it: %s",
		async (_name, { from, to, ...rest }, code) => {
			const input = {
				id: randomUUID(),
				...rest,
				from: from && (ids[from] as string),
				to: to && (ids[to] as string),
			};
			const taken = await api.budget.previewMove(input).then(
				() => true,
				() => false,
			);
			const db = device.createDeviceDb();
			db.load(rows);
			const outcome = await device.handlers.checkMove(db, {
				row: {
					id: input.id,
					month: input.month,
					fromEnvelopeId: input.from,
					toEnvelopeId: input.to,
					amount: input.amount,
					kind: input.kind,
				},
				at: NOW,
				userId,
				timeZone: ZONE,
			});
			expect([taken, outcome.ok]).toEqual([code === null, code === null]);
			if (code) expect(outcome).toMatchObject({ error: { code } });
		},
	);

	function move(
		month: number,
		from: string,
		to: string | null,
		amount: string,
	): Move {
		return { month, from, to, amount, kind: to ? "MOVE" : "UNASSIGN" };
	}
	function cover(from: string | null, to: string, amount: string): Move {
		return { month: NOW_MONTH, from, to, amount, kind: "COVER" };
	}
});
