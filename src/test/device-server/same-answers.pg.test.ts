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
import { MovementKind } from "~prisma";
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
 * A budget movement kept after a restore is written without its route, so the
 * phone asks `checkMove` first, for every kind. By hand, in ARS: this month Food
 * was given 300.00, Rest 100.00 and Fun 40.00, of which 30.00 is spent. For
 * November Food was given 50.00 and took 20.00 from Rest, so it starts with
 * 370.00, of which only the 50.00 can go back.
 */
describe("a budget movement that is kept", () => {
	const [LAST, NOW_MONTH, NEXT, LATER] = [202609, 202610, 202611, 202612];
	const OVER = "not_enough_left";
	type Names = Record<string, string>;
	interface Kept {
		kind: MovementKind;
		month: number;
		from: string | null;
		to: string | null;
		amount: string;
		batchId: string | null;
	}
	const row = (
		kind: MovementKind,
		month: number,
		from: string | null,
		to: string | null,
		amount: string,
		batchId: string | null = null,
	): Kept => ({ kind, month, from, to, amount, batchId });

	/** A budget of one's own, with envelopes by name; on Limits, Food and Fun have one of 100.00. */
	async function newBudget(style: "EVERY_DOLLAR" | "LIMITS" = "EVERY_DOLLAR") {
		const userId = (await createTestUser()).user.id;
		await adminDb.user.update({
			where: { id: userId },
			data: { homeCurrency: "ARS", defaultCurrency: "ARS", timeZone: ZONE },
		});
		const category = await fixtureDb.category.create({
			data: { userId, name: "Cinema", color: "blue" },
		});
		const api = await apiOf(userId);
		const envelope = (key: string, more: object = {}) => ({
			key,
			name: key,
			groupKey: "g",
			kind: "MONTHLY" as const,
			isDefault: false,
			...more,
		});
		const limit = style === "LIMITS" && {
			target: { kind: "MONTHLY", amount: "100", mode: "SET_ASIDE" },
		};
		await api.budget.setup({
			style,
			currency: "ARS",
			...(style === "EVERY_DOLLAR" && { startingMoney: "1000" }),
			groups: [{ key: "g", name: "All", role: null }],
			envelopes: [
				envelope("food", { ...limit }),
				envelope("old"),
				envelope("empty"),
				envelope("fun", { categoryIds: [category.id], ...limit }),
				envelope("rest", { isDefault: true }),
			],
		} as never);
		const ids: Names = { nobodys: randomUUID() };
		for (const { id, name } of await adminDb.envelope.findMany({
			where: { book: { createdById: userId } },
		}))
			ids[name] = id;
		const assign = (
			month: number,
			name: string,
			amount: string,
			mode: "add" | "set" = "add",
		) => ({
			batchId: randomUUID(),
			month,
			mode,
			items: [{ id: randomUUID(), envelopeId: ids[name] as string, amount }],
		});
		const archive = (name: string) =>
			adminDb.envelope.update({
				where: { id: ids[name] },
				data: { archivedAt: new Date() },
			});
		/** What the phone says of a row, over what the person has now: its refusal, or null. */
		async function refusal({ from, to, ...kept }: Kept, rows?: FullRow[]) {
			const db = device.createDeviceDb();
			db.load(rows ?? (await rowsOf(userId)));
			const outcome = await device.handlers.checkMove(db, {
				row: {
					...kept,
					id: randomUUID(),
					fromEnvelopeId: from && (ids[from] as string),
					toEnvelopeId: to && (ids[to] as string),
				},
				at: NOW,
				userId,
				timeZone: ZONE,
			});
			return outcome.ok ? null : outcome.error;
		}
		const onPhone = async (kept: Kept, rows?: FullRow[]) =>
			(await refusal(kept, rows))?.code ?? null;
		const move = (month: number, from: string, to: string, amount: string) =>
			api.budget.move({
				id: randomUUID(),
				month,
				from: ids[from] as string,
				to: ids[to] as string,
				amount,
				kind: "MOVE",
			});
		const spend = (amount: string) =>
			api.expenses.create({
				title: "Film",
				amount,
				currency: "ARS",
				date: "2026-10-14",
				categoryId: category.id,
			});
		/** The movements of a kind the server has, as the phone names them. */
		async function written(kind: MovementKind): Promise<Kept[]> {
			const nameOf = (id: string | null) =>
				Object.keys(ids).find((name) => id && ids[name] === id) ?? null;
			const found = await adminDb.budgetMovement.findMany({
				where: { book: { createdById: userId }, kind },
				orderBy: { amount: "desc" },
			});
			return found.map((m) => ({
				...{ kind, month: m.month, batchId: m.batchId },
				from: nameOf(m.fromEnvelopeId),
				to: nameOf(m.toEnvelopeId),
				amount: String(m.amount),
			}));
		}
		return {
			...{ api, userId, ids, category, spend, written },
			...{ assign, archive, move, refusal, onPhone },
		};
	}
	const isTaken = (call: Promise<unknown>) =>
		call.then(
			() => true,
			() => false,
		);

	let budget: Awaited<ReturnType<typeof newBudget>>;
	let rows: FullRow[];
	beforeAll(async () => {
		budget = await newBudget();
		const { api, assign, userId } = budget;
		await budget.archive("old");
		for (const given of [
			assign(NOW_MONTH, "food", "300"),
			assign(NOW_MONTH, "rest", "100"),
			assign(NOW_MONTH, "fun", "40"),
			assign(NEXT, "food", "50"),
		])
			await api.budget.assign(given);
		await budget.spend("30");
		await budget.move(NEXT, "rest", "food", "20");
		rows = await rowsOf(userId);
	}, 60_000);

	type Case = [name: string, row: Kept, code: string | null, setTo?: string];
	it.each<Case>([
		["all of it", row("MOVE", NOW_MONTH, "food", "rest", "300"), null],
		["a cent more", row("MOVE", NOW_MONTH, "food", "rest", "300.01"), OVER],
		["more than unspent", row("MOVE", NOW_MONTH, "fun", "rest", "40"), OVER],
		["all taken back", row("UNASSIGN", NOW_MONTH, "food", null, "300"), null],
		["more taken back", row("UNASSIGN", NOW_MONTH, "food", null, "301"), OVER],
		["from an empty one", row("COVER", NOW_MONTH, "empty", "food", "1"), OVER],
		["from the pool", row("COVER", NOW_MONTH, null, "food", "5000"), null],
		["next month's own", row("UNASSIGN", NEXT, "food", null, "50"), null],
		["what is carried", row("UNASSIGN", NEXT, "food", null, "50.01"), OVER],
		["last month", row("MOVE", LAST, "food", "rest", "1"), "month_closed"],
		["too far ahead", row("MOVE", LATER, "food", "rest", "1"), "invalid"],
		["to an archived", row("MOVE", NOW_MONTH, "food", "old", "1"), "invalid"],
		[
			"to nobody's",
			row("MOVE", NOW_MONTH, "food", "nobodys", "1"),
			"not_found",
		],
		["to itself", row("MOVE", NOW_MONTH, "food", "food", "1"), "invalid"],

		["added", row("ASSIGN", NOW_MONTH, null, "food", "9999"), null],
		[
			"added last month",
			row("ASSIGN", LAST, null, "food", "1"),
			"month_closed",
		],
		["added too far ahead", row("ASSIGN", LATER, null, "food", "1"), "invalid"],
		["added to an old", row("ASSIGN", NOW_MONTH, null, "old", "1"), "invalid"],
		["added to none", row("ASSIGN", NEXT, null, "nobodys", "1"), "not_found"],

		// Set to the amount that makes the row's difference.
		["raised", row("SET", NOW_MONTH, null, "food", "5"), null, "305"],
		["set below spent", row("SET", NOW_MONTH, "fun", null, "40"), null, "0"],
		["set, its own", row("SET", NEXT, "food", null, "50"), null, "20"],
		[
			"set, a cent more",
			row("SET", NEXT, "food", null, "50.01"),
			OVER,
			"19.99",
		],
		[
			"set last month",
			row("SET", LAST, null, "food", "1"),
			"month_closed",
			"1",
		],
		[
			"set an archived",
			row("SET", NOW_MONTH, null, "old", "1"),
			"invalid",
			"1",
		],
	])(
		"is refused on the phone when the server refuses it: %s",
		async (_name, kept, code, setTo) => {
			const { api, ids, assign, onPhone } = budget;
			const { kind, month, from, to, amount } = kept;
			const envelope = (from ?? to) as string;
			const asked =
				kind === "ASSIGN"
					? api.budget.previewAssign(assign(month, envelope, amount))
					: kind === "SET"
						? api.budget.previewAssign(
								assign(month, envelope, setTo as string, "set"),
							)
						: api.budget.previewMove({
								id: randomUUID(),
								month,
								from: from && (ids[from] as string),
								to: to && (ids[to] as string),
								amount,
								kind: kind as "MOVE",
							});
			expect([await isTaken(asked), await onPhone(kept, rows)]).toEqual([
				code === null,
				code,
			]);
		},
	);

	it("an undo takes back what is spent this month, and of a later month only what was given there", async () => {
		const { api, ids, assign, archive, move, onPhone } = await newBudget();
		const given = await api.budget.assign(assign(NOW_MONTH, "food", "100"));
		const later = await api.budget.assign(assign(NEXT, "food", "50"));
		const undo = (token: string | null) =>
			isTaken(api.budget.previewUndo({ token: token as string }));
		await move(NOW_MONTH, "food", "rest", "100");
		// Food holds nothing now, and goes 100.00 below.
		expect(await undo(given.undo)).toBe(true);
		expect(
			await onPhone(row("UNDO", NOW_MONTH, "food", null, "100")),
		).toBeNull();

		// An archived envelope does not keep an undo from its month's money.
		await archive("food");
		expect(await undo(given.undo)).toBe(true);
		expect(
			await onPhone(row("UNDO", NOW_MONTH, "food", null, "100")),
		).toBeNull();
		await adminDb.envelope.update({
			where: { id: ids.food },
			data: { archivedAt: null },
		});

		expect(await undo(later.undo)).toBe(true);
		expect(await onPhone(row("UNDO", NEXT, "food", null, "50"))).toBeNull();
		await move(NEXT, "food", "rest", "10");
		expect(await undo(later.undo)).toBe(false);
		expect(await onPhone(row("UNDO", NEXT, "food", null, "50"))).toBe(OVER);
	}, 60_000);

	it("fixing a negative pool takes no more than each envelope holds", async () => {
		const { api, userId, ids, assign, archive, move, onPhone } =
			await newBudget();
		// 1,000.00 to give and 1,300.00 given: the fullest gives first, then the next.
		await api.budget.assign(assign(NOW_MONTH, "food", "250"));
		await api.budget.assign(assign(NOW_MONTH, "rest", "1050"));
		await move(NOW_MONTH, "rest", "empty", "850");
		await archive("empty");
		const before = await rowsOf(userId);
		await api.budget.fixNegative({ batchId: randomUUID() });
		const written = await adminDb.budgetMovement.findMany({
			where: { book: { createdById: userId }, kind: "FIX_NEGATIVE" },
			orderBy: { amount: "desc" },
		});
		expect(written.map((m) => [m.fromEnvelopeId, Number(m.amount)])).toEqual([
			[ids.food, 250],
			[ids.rest, 50],
		]);
		const fix = (from: string, amount: string) =>
			onPhone(row("FIX_NEGATIVE", NOW_MONTH, from, null, amount), before);
		expect(await fix("food", "250")).toBeNull();
		expect(await fix("rest", "50")).toBeNull();
		expect(await fix("food", "250.01")).toBe(OVER);
	}, 60_000);

	it("an overspend is carried up to what the envelope went over last month, less what it carried", async () => {
		vi.setSystemTime(new Date("2026-09-10T15:00:00.000Z"));
		const { api, ids, category, assign, onPhone } = await newBudget();
		// Fun was given 100.00 in September and spent 130.00: 30.00 over.
		await api.budget.assign(assign(LAST, "fun", "100"));
		await api.expenses.create({
			title: "Play",
			amount: "130",
			currency: "ARS",
			date: "2026-09-10",
			categoryId: category.id,
		});
		vi.setSystemTime(new Date(NOW));
		const carry = (amount: string) => ({
			id: randomUUID(),
			envelopeId: ids.fun as string,
			amount,
		});
		await api.budget.carryOverspend(carry("20"));
		for (const [amount, code] of [
			["10", null],
			["10.01", "not_overspent"],
		] as const) {
			expect(
				await isTaken(api.budget.previewCarryOverspend(carry(amount))),
			).toBe(code === null);
			expect(
				await onPhone(row("CARRY_OVERSPEND", NOW_MONTH, "fun", null, amount)),
			).toBe(code);
		}
	}, 60_000);

	it("a What if takes no more than its source holds now, To assign included", async () => {
		const { api, ids, assign, move, onPhone } = await newBudget();
		await api.budget.assign(assign(NOW_MONTH, "food", "100"));
		const draftId = randomUUID();
		/** Whether the server applies a What if with these moves, and what the phone says of the first. */
		async function asked(
			...moves: [from: string | null, to: string | null, amount: string][]
		) {
			await api.budget.saveDraft({
				id: draftId,
				kind: "WHAT_IF",
				month: NOW_MONTH,
				moves: moves.map(([from, to, amount]) => ({
					id: randomUUID(),
					from: from && (ids[from] as string),
					to: to && (ids[to] as string),
					amount,
				})),
			});
			const batchId = randomUUID();
			const [[from, to, amount]] = moves as [(typeof moves)[0]];
			return [
				await isTaken(api.budget.previewApplyDraft({ draftId, batchId })),
				await onPhone(row("PLAN_APPLY", NOW_MONTH, from, to, amount, batchId)),
			];
		}
		expect(await asked(["food", "rest", "100"])).toEqual([true, null]);
		expect(await asked(["food", null, "100"])).toEqual([true, null]);
		expect(await asked(["food", "rest", "5000"])).toEqual([false, OVER]);
		// 1,000.00 less the 100.00 given: 900.00 are not planned yet.
		expect(await asked([null, "fun", "900"])).toEqual([true, null]);
		expect(await asked([null, "fun", "900.01"])).toEqual([false, "invalid"]);
		// The next step of a chain is refused alone: nobody knows what came first.
		expect(await asked(["rest", "fun", "100"])).toEqual([false, OVER]);

		// The 100.00 went to Fun since.
		await move(NOW_MONTH, "food", "fun", "100");
		expect(await asked(["food", "rest", "100"])).toEqual([false, OVER]);
	}, 60_000);

	it("a month is funded once, whoever funds it; a changed limit has no cap", async () => {
		const { api, userId, written, spend, ids, refusal } =
			await newBudget("LIMITS");
		const funding = await written("PLAN_FUND");
		expect(funding.map((m) => Number(m.amount))).toEqual([100, 100]);
		const [first, second] = funding as [Kept, Kept];
		expect(first.batchId).toBe(second.batchId);
		const funded = await rowsOf(userId);
		const without = (lost: (movement: FullRow["row"]) => boolean) =>
			funded.filter((r) => r.table !== "BudgetMovement" || !lost(r.row));

		// Another look at the month: the server leaves it as it is.
		await api.budget.month({});
		expect(await written("PLAN_FUND")).toHaveLength(2);
		const again = { ...first, batchId: randomUUID() };
		expect(await refusal(again, funded)).toEqual({
			code: "invalid",
			status: 409,
			data: { madeAgain: true },
		});
		// Lost, and not made again yet. Then its own rows, one after the other.
		expect(
			await refusal(
				first,
				without((m) => !!m.batchId),
			),
		).toBeNull();
		const half = without(
			(m) => !!m.batchId && m.toEnvelopeId === ids[second.to ?? ""],
		);
		expect(half).toHaveLength(funded.length - 1);
		expect(await refusal(second, half)).toBeNull();
		// Closed since: it is not made again, so the choice stays listed.
		expect(await refusal({ ...first, month: LAST }, funded)).toEqual({
			code: "month_closed",
			status: 409,
		});

		// 90.00 of Fun's 100.00 are spent, and its limit goes down to 20.00.
		await spend("90");
		const before = await rowsOf(userId);
		await api.budget.setLimit({
			id: randomUUID(),
			envelopeId: ids.fun as string,
			amount: "20",
			scope: "THIS_MONTH",
		});
		const lower = (await written("PLAN_FUND")).find((m) => !m.batchId);
		expect(lower).toMatchObject({ from: "fun", to: null });
		expect(Number(lower?.amount)).toBe(80);
		expect(await refusal(lower as Kept, before)).toBeNull();
	}, 60_000);

	it("what an envelope edit pays back has no cap, and a move of the person's has", async () => {
		const { api, userId, ids, category, assign, spend, written, onPhone } =
			await newBudget();
		// Fun was given 50.00 and spent 80.00 in a category that gets an envelope of its own.
		await api.budget.assign(assign(NOW_MONTH, "fun", "50"));
		await spend("80");
		const change = randomUUID();
		await api.budget.createEnvelope({
			id: change,
			name: "cinema",
			groupId: null,
			categoryIds: [category.id],
		});
		ids.cinema = change;
		const paid = await written("MOVE");
		expect(paid).toMatchObject([
			{ from: "fun", to: "cinema", batchId: change },
		]);
		expect(Number(paid[0]?.amount)).toBe(80);
		const lost = (await rowsOf(userId)).filter(
			({ row: r }) => r.batchId !== change,
		);
		expect(await onPhone(paid[0] as Kept, lost)).toBeNull();
		expect(await onPhone({ ...(paid[0] as Kept), batchId: null }, lost)).toBe(
			OVER,
		);
	}, 60_000);

	it("a reset takes what is left and fills what is missing, and no more", async () => {
		const { api, userId, assign, spend, written, onPhone } = await newBudget();
		// Food holds 300.00, and Fun is 30.00 below.
		await api.budget.assign(assign(NOW_MONTH, "food", "300"));
		await spend("30");
		const before = await rowsOf(userId);
		await api.budget.reset({ batchId: randomUUID() });
		const made = await written("RESET");
		expect(made).toMatchObject([
			{ from: "food", to: null },
			{ from: null, to: "fun" },
		]);
		const after = await rowsOf(userId);
		for (const [i, code] of [OVER, "invalid"].entries()) {
			expect(await onPhone(made[i] as Kept, before)).toBeNull();
			// Nothing is left or missing now: the server refuses, and so does the phone.
			expect(await onPhone(made[i] as Kept, after)).toBe(code);
		}
		expect(
			await isTaken(api.budget.previewReset({ batchId: randomUUID() })),
		).toBe(false);
		const reset = (from: string | null, to: string | null, amount: string) =>
			onPhone(row("RESET", NOW_MONTH, from, to, amount), before);
		expect(await reset("food", null, "5000")).toBe(OVER);
		expect(await reset(null, "fun", "30.01")).toBe("invalid");
		expect(await reset(null, "food", "100")).toBe("invalid");
	}, 60_000);

	it("a negative pool is fixed by what it is short, and not when nothing is", async () => {
		const { api, userId, assign, written, onPhone } = await newBudget();
		const fix = (rows: FullRow[], amount: string) =>
			onPhone(row("FIX_NEGATIVE", NOW_MONTH, "food", null, amount), rows);
		await api.budget.assign(assign(NOW_MONTH, "food", "500"));
		const enough = await rowsOf(userId);
		expect(
			await isTaken(api.budget.previewFixNegative({ batchId: randomUUID() })),
		).toBe(false);
		expect(await fix(enough, "300")).toBe("invalid");

		// 1,050.00 given of 1,000.00: 50.00 short.
		await api.budget.assign(assign(NOW_MONTH, "food", "550"));
		const short = await rowsOf(userId);
		await api.budget.fixNegative({ batchId: randomUUID() });
		const [made] = await written("FIX_NEGATIVE");
		expect(Number(made?.amount)).toBe(50);
		expect(await onPhone(made as Kept, short)).toBeNull();
		expect(await fix(short, "50.01")).toBe("invalid");
		// It was fixed after the restore already.
		expect(await onPhone(made as Kept)).toBe("invalid");
	}, 60_000);

	it("an archived envelope gives back what it held, and one that holds nothing is not archived", async () => {
		const { api, userId, ids, assign, move, spend, written, onPhone } =
			await newBudget();
		await api.budget.assign(assign(NOW_MONTH, "food", "100"));
		await spend("30");
		const archive = (name: string) => ({
			id: randomUUID(),
			envelopeId: ids[name] as string,
		});
		const before = await rowsOf(userId);
		expect(
			await isTaken(api.budget.previewArchiveEnvelope(archive("fun"))),
		).toBe(false);
		expect(await onPhone(row("ARCHIVE", NOW_MONTH, "fun", null, "1"))).toBe(
			OVER,
		);
		await move(NOW_MONTH, "food", "rest", "100");
		const moved = await rowsOf(userId);
		await move(NOW_MONTH, "rest", "food", "100");
		await api.budget.archiveEnvelope(archive("food"));
		const [made] = await written("ARCHIVE");
		expect(made).toMatchObject({ from: "food", to: null });
		expect(await onPhone(made as Kept, before)).toBeNull();
		expect(await onPhone(made as Kept, moved)).toBe(OVER);
	}, 60_000);

	const KINDS = Object.values(MovementKind);
	/** The kinds whose own write may leave an envelope below zero this month. */
	const BELOW: readonly MovementKind[] = ["SET", "UNDO", "PLAN_FUND"];
	const BY_THE_APP: readonly MovementKind[] = ["RULE"];
	it.each(KINDS)("%s out of an empty envelope", async (kind) => {
		const to = kind === "MOVE" || kind === "COVER" ? "rest" : null;
		const code = await budget.onPhone(
			row(kind, NOW_MONTH, "empty", to, "5"),
			rows,
		);
		// No month of this budget has closed, so nothing is carried from one.
		const refused = kind === "CARRY_OVERSPEND" ? "invalid" : OVER;
		expect(code).toBe(BELOW.includes(kind) ? null : refused);
	});
	it.each(KINDS)(
		"%s is refused in a closed month, for an envelope that is gone and, but for an undo, an archived one",
		async (kind) => {
			// These two always go to an envelope.
			const to = kind === "MOVE" || kind === "COVER" ? "rest" : null;
			const refusals = [
				await budget.refusal(row(kind, LAST, "food", to, "1"), rows),
				await budget.refusal(row(kind, NOW_MONTH, "old", to, "1"), rows),
				await budget.refusal(row(kind, NOW_MONTH, "nobodys", to, "1"), rows),
			];
			// The app makes these again by itself, and the refusal says so.
			const mark = BY_THE_APP.includes(kind)
				? { data: { madeAgain: true } }
				: {};
			const archived = kind === "UNDO" ? null : "invalid";
			expect(refusals).toEqual(
				["month_closed", archived, "not_found"].map(
					(code) => code && { code, status: 409, ...mark },
				),
			);
			// Where the money goes is looked at too; a take back goes to no envelope.
			if (kind !== "UNASSIGN")
				expect(
					await budget.onPhone(row(kind, NOW_MONTH, "food", "old", "1"), rows),
				).toBe(archived);
		},
	);
});
