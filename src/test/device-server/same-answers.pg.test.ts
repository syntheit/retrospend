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
		revertsId: string | null;
	}
	const row = (
		kind: MovementKind,
		month: number,
		from: string | null,
		to: string | null,
		amount: string,
		{ batchId = null, revertsId = null }: Partial<Kept> = {},
	): Kept => ({ kind, month, from, to, amount, batchId, revertsId });

	type Style = "EVERY_DOLLAR" | "LIMITS";
	/** What a person starts a budget with; on Limits, Food and Fun have one of 100.00. */
	function setupOf(style: Style, categoryId: string) {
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
		return {
			style,
			currency: "ARS",
			...(style === "EVERY_DOLLAR" && { startingMoney: "1000" }),
			groups: [{ key: "g", name: "All", role: null }],
			envelopes: [
				envelope("food", { ...limit }),
				envelope("old"),
				envelope("empty"),
				envelope("fun", { categoryIds: [categoryId], ...limit }),
				envelope("rest", { isDefault: true }),
			],
		};
	}
	async function newPerson() {
		const userId = (await createTestUser()).user.id;
		await adminDb.user.update({
			where: { id: userId },
			data: { homeCurrency: "ARS", defaultCurrency: "ARS", timeZone: ZONE },
		});
		const category = await fixtureDb.category.create({
			data: { userId, name: "Cinema", color: "blue" },
		});
		return { userId, category, api: await apiOf(userId) };
	}

	/** A budget of one's own, with envelopes by name. */
	async function newBudget(style: Style = "EVERY_DOLLAR") {
		const { userId, category, api } = await newPerson();
		await api.budget.setup(setupOf(style, category.id) as never);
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
		return {
			...{ api, userId, ids, category, spend },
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

	it("a SET that would leave less than nothing is refused, though the server may set it", async () => {
		const { api, assign, onPhone } = budget;
		// Fun was given 40.00 and spent 30.00.
		expect(
			await isTaken(
				api.budget.previewAssign(assign(NOW_MONTH, "fun", "0", "set")),
			),
		).toBe(true);
		const lower = (by: string) =>
			onPhone(row("SET", NOW_MONTH, "fun", null, by), rows);
		expect([await lower("40"), await lower("10")]).toEqual([OVER, null]);
	});

	it("an undo takes back what is spent this month, and of a later month only what was given there", async () => {
		const { api, userId, assign, archive, move, onPhone } = await newBudget();
		const given = await api.budget.assign(assign(NOW_MONTH, "food", "100"));
		const later = await api.budget.assign(assign(NEXT, "food", "50"));
		const [now, next] = await adminDb.budgetMovement.findMany({
			where: { book: { createdById: userId } },
			orderBy: { month: "asc" },
		});
		/** Whether the server takes the undo, and what the phone says of its row. */
		const undo = async (of: typeof given, original: typeof now) => [
			await isTaken(api.budget.previewUndo({ token: of.undo as string })),
			await onPhone(
				row("UNDO", original?.month ?? 0, "food", null, `${original?.amount}`, {
					revertsId: original?.id,
				}),
			),
		];
		await move(NOW_MONTH, "food", "rest", "100");
		// Food holds nothing now, and goes 100.00 below.
		expect(await undo(given, now)).toEqual([true, null]);
		expect(await undo(later, next)).toEqual([true, null]);
		await move(NEXT, "food", "rest", "10");
		expect(await undo(later, next)).toEqual([false, OVER]);
		// An archived envelope does not keep an undo from its month's money.
		await archive("food");
		expect(await undo(given, now)).toEqual([true, null]);
	}, 60_000);

	/** What becomes of each kind. A new one does not compile until it is sorted here too. */
	const SORTED: Record<MovementKind, "kept" | "made again" | "make again"> = {
		...{ ASSIGN: "kept", SET: "kept", COVER: "kept", UNASSIGN: "kept" },
		...{ MOVE: "kept", UNDO: "kept", RULE: "made again" },
		...{ PLAN_FUND: "make again", PLAN_APPLY: "make again" },
		...{ FIX_NEGATIVE: "make again", CARRY_OVERSPEND: "make again" },
		...{ RESET: "make again", ARCHIVE: "make again" },
		...{ MIGRATION: "make again", AUTO_FILL: "make again" },
	};
	const KINDS = Object.values(MovementKind);
	const MAKE_AGAIN = { code: "make_again", status: 409 };
	const MADE_AGAIN = { data: { madeAgain: true } };
	it.each(KINDS)("%s is sorted, and so is the undo of one", async (kind) => {
		const { refusal, ids } = budget;
		/** The rows with one more: a movement of this kind, to be taken back. */
		const withOne = (batchId: string | null): FullRow[] => {
			const some = rows.find((r) => r.table === "BudgetMovement") as FullRow;
			const more = { id: "one", kind, batchId, month: NOW_MONTH, amount: "1" };
			const ends = { fromEnvelopeId: null, toEnvelopeId: ids.food };
			return [
				...rows,
				{ ...some, id: "one", row: { ...some.row, ...more, ...ends } },
			];
		};
		const undoOf = (batchId: string | null) =>
			refusal(
				row("UNDO", NOW_MONTH, "food", null, "1", { revertsId: "one" }),
				withOne(batchId),
			);
		// These two always go to an envelope.
		const to = kind === "MOVE" || kind === "COVER" ? "rest" : null;
		const revertsId = rows.find((r) => r.row.kind === "ASSIGN")?.id;
		const ask = (month: number, from: string, batchId: string | null = null) =>
			refusal(row(kind, month, from, to, "1", { batchId, revertsId }), rows);

		if (SORTED[kind] === "make again") {
			// In any month and of any envelope: nobody can tell what else it needs.
			for (const month of [NOW_MONTH, LAST])
				expect(await ask(month, "food")).toEqual(MAKE_AGAIN);
			expect(await undoOf(null)).toEqual(MAKE_AGAIN);
		} else {
			const mark = SORTED[kind] === "made again" ? MADE_AGAIN : {};
			const archived = kind === "UNDO" ? null : "invalid";
			expect([
				await ask(NOW_MONTH, "food"),
				await ask(LAST, "food"),
				await ask(NOW_MONTH, "old"),
				await ask(NOW_MONTH, "nobodys"),
			]).toEqual(
				[null, "month_closed", archived, "not_found"].map(
					(code) => code && { code, status: 409, ...mark },
				),
			);
			if (kind !== "UNDO") expect(await undoOf(null)).toBeNull();
		}
		// With a batch: a step of an envelope edit, and the funding of a month.
		const batched = { MOVE: {}, PLAN_FUND: MADE_AGAIN };
		if (kind !== "MOVE" && kind !== "PLAN_FUND") return;
		for (const month of [NOW_MONTH, LAST])
			expect(await ask(month, "food", "batch")).toEqual({
				...MAKE_AGAIN,
				...batched[kind],
			});
		expect(await undoOf("batch")).toEqual(MAKE_AGAIN);
	});

	it("an undo of what is not there is refused", async () => {
		const undo = (revertsId: string | null) =>
			budget.refusal(
				row("UNDO", NOW_MONTH, "food", null, "1", { revertsId }),
				rows,
			);
		expect([await undo("gone"), await undo(null)]).toEqual([
			MAKE_AGAIN,
			MAKE_AGAIN,
		]);
	});

	// ── What real actions leave, lost and kept ────────────────────────────────

	type Budget = Awaited<ReturnType<typeof newBudget>>;
	type Step = [route: string, input: object, at?: string];
	/** The rows a phone makes by itself; a choice has none of them alone. */
	const BY_ITSELF = ["BudgetDirty", "BudgetRowValue", "MonthClose", "User"];

	/** A phone with these rows. */
	function phoneWith(userId: string, held: readonly FullRow[]) {
		const db = device.createDeviceDb();
		db.load(held);
		const client = db.client as Pick<typeof adminDb, "budgetMovement">;
		return {
			db,
			/** Does it with the real handler, and answers what it changed. */
			async act([route, input, at = NOW]: Step): Promise<FullRow[]> {
				const tx = db.begin();
				const outcome = await device.handlers.run(db, {
					route: route.split("."),
					input,
					at,
					seed: `${route} ${at} ${JSON.stringify(input)}`,
					userId,
					timeZone: ZONE,
				});
				expect(outcome).toMatchObject({ ok: true });
				const changes = db.changesSince(tx);
				tx.commit();
				return changes.flatMap(({ table, id, after }) =>
					after && !BY_ITSELF.includes(table)
						? [{ table, id, row: after }]
						: [],
				);
			},
			movements: (kind?: MovementKind) =>
				client.budgetMovement.findMany({ where: { kind, month: NOW_MONTH } }),
		};
	}

	/**
	 * Keeps what was lost on a phone with the restored rows, one movement at a
	 * time as device-sync does it. `leftOut`: what the app makes again.
	 */
	async function keep(
		userId: string,
		restored: readonly FullRow[],
		lost: readonly FullRow[],
	) {
		const phone = phoneWith(userId, restored);
		const isMovement = ({ table }: FullRow) => table === "BudgetMovement";
		const others = lost.filter((r) => !isMovement(r));
		phone.db.load(others);
		const leftOut: unknown[] = [];
		for (const { row: kept, ...rest } of lost.filter(isMovement)) {
			const before = await phone.movements();
			const asked = { at: NOW, userId, timeZone: ZONE };
			const outcome = await device.handlers.checkMove(phone.db, {
				row: kept,
				...asked,
			});
			expect(await phone.movements()).toEqual(before);
			if (outcome.ok) phone.db.load([{ ...rest, row: kept }]);
			else if (outcome.error.data) leftOut.push(kept.kind);
			else return { phone, leftOut, refused: outcome.error.code };
		}
		return { phone, leftOut, refused: null };
	}

	const draftId = randomUUID();
	const newEnvelope = ({ category }: Budget, name: string): Step => [
		"budget.createEnvelope",
		{ id: randomUUID(), name, groupId: null, categoryIds: [category.id] },
	];
	it.each<
		[
			name: string,
			style: Style,
			lost: (b: Budget) => Step[],
			/** What another phone did on the restored server since. */
			since?: (b: Budget) => Step[],
		]
	>([
		[
			"the envelope edit another phone made as well",
			"EVERY_DOLLAR",
			(b) => [newEnvelope(b, "films")],
			(b) => [newEnvelope(b, "films")],
		],
		[
			"two edits of one category",
			"EVERY_DOLLAR",
			(b) => [newEnvelope(b, "films"), newEnvelope(b, "cinema")],
		],
		[
			"a What if",
			"EVERY_DOLLAR",
			() => [["budget.applyDraft", { draftId, batchId: randomUUID() }]],
		],
		[
			"a combine",
			"EVERY_DOLLAR",
			({ ids }) => [
				[
					"budget.mergeEnvelopes",
					{ id: randomUUID(), intoId: ids.food, fromIds: [ids.fun] },
				],
			],
		],
		[
			"a changed limit",
			"LIMITS",
			({ ids }) => [
				[
					"budget.setLimit",
					{
						...{ id: randomUUID(), envelopeId: ids.fun },
						...{ amount: "90", scope: "THIS_MONTH" },
					},
				],
			],
		],
	])(
		"%s is not kept, and nothing of it is written",
		async (name, style, lose, since) => {
			const b = await newBudget(style);
			if (style === "EVERY_DOLLAR") {
				await b.api.budget.assign(b.assign(NOW_MONTH, "food", "100"));
				await b.api.budget.assign(b.assign(NOW_MONTH, "fun", "300"));
			}
			await b.spend("80");
			if (name === "a What if")
				await b.api.budget.saveDraft({
					id: draftId,
					kind: "WHAT_IF",
					month: NOW_MONTH,
					moves: [
						{
							...{ id: randomUUID(), amount: "100" },
							...{ from: ids(b, "food"), to: ids(b, "rest") },
						},
					],
				});
			const base = await rowsOf(b.userId);
			const [mine, server] = [
				phoneWith(b.userId, base),
				phoneWith(b.userId, base),
			];
			const restored = [...base];
			for (const step of since?.(b) ?? [])
				restored.push(...(await server.act(step)));
			const lost: FullRow[][] = [];
			for (const step of lose(b)) lost.push(await mine.act(step));
			// All of it, and each action by itself.
			for (const choice of [lost.flat(), ...lost]) {
				const { refused, leftOut } = await keep(b.userId, restored, choice);
				expect([refused, leftOut]).toEqual(["make_again", []]);
			}
		},
		60_000,
	);
	const ids = (b: Budget, name: string) => b.ids[name] as string;

	/** The month's funding once somebody looks at it, and looks again. */
	async function fundingSeen({ act, movements }: ReturnType<typeof phoneWith>) {
		await act(["budget.verdict", {}]);
		await act(["budget.verdict", {}]);
		const funding = await movements("PLAN_FUND");
		return funding.map((m) => Number(m.amount));
	}
	const FUNDING = ["PLAN_FUND", "PLAN_FUND"];
	const FIRST = "2026-10-01T12:00:00.000Z";

	it("the salary of the 1st is kept without the funding that came with its rule, and the month is funded once", async () => {
		vi.setSystemTime(new Date("2026-09-10T15:00:00.000Z"));
		const { api, userId, ids } = await newBudget("LIMITS");
		await api.budget.createRule({
			id: randomUUID(),
			name: "Save",
			match: { kind: "ANY" },
			action: { kind: "AMOUNT", amount: "50" },
			envelopeId: ids.rest,
		} as never);
		vi.setSystemTime(new Date(NOW));
		const base = await rowsOf(userId);
		const { act } = phoneWith(userId, base);
		const salary = { id: randomUUID(), title: "Salary", amount: "900" };
		const lost = [
			...(await act([
				"income.create",
				{ ...salary, currency: "ARS", date: "2026-10-01" },
				FIRST,
			])),
			...(await act(["budget.verdict", {}, FIRST])),
		];
		const { phone, leftOut, refused } = await keep(userId, base, lost);
		expect([refused, leftOut]).toEqual([null, FUNDING]);
		expect(await fundingSeen(phone)).toEqual([100, 100]);
		const [ruled, ...more] = await phone.movements("RULE");
		expect([ruled?.sourceExpenseId, more]).toEqual([salary.id, []]);
	}, 60_000);

	it("leaving Limits before the month was funded is kept without the funding, which nobody makes then", async () => {
		vi.setSystemTime(new Date("2026-09-10T15:00:00.000Z"));
		const { userId } = await newBudget("LIMITS");
		vi.setSystemTime(new Date(NOW));
		const base = await rowsOf(userId);
		const style = { style: "EVERY_DOLLAR", haveNow: "500" };
		const lost = await phoneWith(userId, base).act([
			"budget.setStyle",
			{ id: randomUUID(), ...style },
			FIRST,
		]);
		expect(lost.map((r) => r.table)).toContain("Expense");
		const { phone, leftOut, refused } = await keep(userId, base, lost);
		expect([refused, leftOut]).toEqual([null, FUNDING]);
		// The money of the switch is there, and a budget on income funds nothing.
		expect(await fundingSeen(phone)).toEqual([]);
	}, 60_000);

	it("a new Limits budget is kept without its funding, and the month is funded once", async () => {
		const { userId, category } = await newPerson();
		const base = await rowsOf(userId);
		const lost = await phoneWith(userId, base).act([
			"budget.setup",
			setupOf("LIMITS", category.id),
		]);
		const { phone, leftOut, refused } = await keep(userId, base, lost);
		expect([refused, leftOut]).toEqual([null, FUNDING]);
		expect(await fundingSeen(phone)).toEqual([100, 100]);
	}, 60_000);

	it("a month's funding is never kept: not beside another, not for a limit that is gone, and its undo is refused", async () => {
		const { userId, ids } = await newBudget("LIMITS");
		const funded = await rowsOf(userId);
		const isFunding = ({ row: r }: FullRow) => r.kind === "PLAN_FUND";
		// Another phone's funding of the same month.
		const lost = await phoneWith(
			userId,
			funded.filter((r) => !isFunding(r)),
		).act(["budget.verdict", {}]);
		const twice = await keep(userId, funded, lost);
		expect([twice.refused, twice.leftOut]).toEqual([null, FUNDING]);
		expect(await fundingSeen(twice.phone)).toEqual([100, 100]);

		// The restore took Fun's limit, so the month was funded for Food alone.
		const foodOnly = funded.flatMap((r) => {
			if (isFunding(r) && r.row.toEnvelopeId === ids.fun) return [];
			const none = { kind: "NONE", targetAmount: null };
			return [r.id === ids.fun ? { ...r, row: { ...r.row, ...none } } : r];
		});
		const one = await keep(userId, foodOnly, lost);
		expect([one.refused, one.leftOut]).toEqual([null, FUNDING]);
		expect(await fundingSeen(one.phone)).toEqual([100]);

		// The person took it back: that is theirs, so it stays listed.
		const batchId = funded.find(isFunding)?.row.batchId;
		const undone = await phoneWith(userId, funded).act([
			"budget.undoMovement",
			{ id: randomUUID(), target: { batchId } },
		]);
		expect(undone.map((r) => r.row.kind)).toEqual(["UNDO", "UNDO"]);
		expect(await keep(userId, funded, undone)).toMatchObject({
			refused: "make_again",
			leftOut: [],
		});
	}, 60_000);
});
