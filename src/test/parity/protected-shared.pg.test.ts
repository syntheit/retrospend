/**
 * P33: own shares count on the phone as they did on the server. An account is
 * seeded with rows everywhere (parity ledger plus seed-rest), then taken apart
 * the way protection does: its personal rows in wire form, its shared rows as
 * GET /sync/shared-rows gives them (no category, no envelope), and its links
 * as sealed records. The three go into the in-memory database
 * (packages/device-db), and the server's own v1 handlers answer the same calls
 * over it and over Postgres.
 *
 * Many handlers open their transaction on the server's global client, not on
 * the one in their context. While the phone answers, every way to a client
 * leads to its own database, and the test counts the statements that reach
 * Postgres: there must be none, or the server would be compared with itself.
 *
 * The rows the phone gets come through the contract's JSON, so a value that
 * does not survive the wire fails here too.
 */
import {
	SEALED_COLUMNS_MODELS,
	SEALED_MODELS,
	SEALED_TABLES,
	type SealedColumnsModel,
	type SealedTable,
} from "@retrospend/api-contract/protection-inventory";
import {
	toWireRow,
	type WireRecord,
} from "@retrospend/api-contract/protection-rows";
import {
	sharedLinkOf,
	withSharedLinks,
} from "@retrospend/api-contract/protection-shared-links";
import type { SharedRow } from "@retrospend/api-contract/protection-shared-rows";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createUserScopedDb } from "~/server/db";
import { registerClient, userTransaction } from "~/server/db-tx";
import { readSharedRows } from "~/server/services/sync/shared-rows";
import { createDeviceDb } from "../../../packages/device-db/src/client";
import { routers } from "../../../packages/device-db/spike/entry";
import { type Entry, runnerOf } from "../../../packages/device-db/spike/runner";
import { type LedgerProfile, P13_PROFILES, seedRates } from "../device-ledger";
import { adminDb } from "../pg-harness";
import { type ParityLedger, SMALL_SIZE, seedParityLedger } from "./ledger";
import { seedParityRates } from "./rates";
import { seedRest } from "./seed-rest";

type Db = ReturnType<typeof createUserScopedDb>;
/** The phone's database while it answers, else null. */
const onPhone = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("~/server/db", async (importOriginal) => {
	const real = await importOriginal<typeof import("~/server/db")>();
	return {
		...real,
		db: new Proxy(real.db, {
			get: (target, key) => Reflect.get((onPhone.db ?? target) as object, key),
		}),
		createUserScopedDb: (userId: string) =>
			(onPhone.db as Db | null) ?? real.createUserScopedDb(userId),
	};
});
vi.mock("~/server/db-tx", async (importOriginal) => {
	const real = await importOriginal<typeof import("~/server/db-tx")>();
	const { db } =
		await vi.importActual<typeof import("~/server/db")>("~/server/db");
	const { db: switched } = await import("~/server/db");
	return {
		...real,
		userTransaction: ((client, ...rest) =>
			real.userTransaction(
				(client as unknown) === switched ? ((onPhone.db as Db | null) ?? db) : client,
				...rest,
			)) as typeof real.userTransaction,
	};
});

const CLOCK = new Date("2026-10-15T15:00:00Z");

/** The figures P33 names: spending, insights, owed and the budget month. */
const CALLS: [string, unknown][] = [
	["figures.read", { ids: "spent,owed.owedToYou,owed.youOwe,netWorth" }],
	["figures.glance", undefined],
	[
		"figures.insightsSummary",
		{ from: "2026-05-01", to: "2026-10-15", compare: "true" },
	],
	["figures.insightsMonths", { to: "2026-10-15" }],
	["figures.insightsYtd", {}],
	["figures.insightsCashflow", { from: "2026-05-01", to: "2026-10-15" }],
	["budget.month", {}],
	["budget.month", { month: 202606 }],
	["budget.leftToSpend", {}],
	["budget.owed", {}],
	["budget.unroutedShares", {}],
	["needsYou.list", {}],
];

type Row = Record<string, unknown>;
type Delegates = Record<string, { findMany(args?: Row): Promise<Row[]> }>;
const delegate = (tx: unknown, model: string) => {
	const found = (tx as Delegates)[model.charAt(0).toLowerCase() + model.slice(1)];
	if (!found) throw new Error(`No table ${model}`);
	return found;
};
const throughJson = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** The account's personal rows, in the form a phone opens them. */
const personalRows = (ledger: ParityLedger): Promise<WireRecord[]> =>
	userTransaction(adminDb, ledger.userId, async (tx) => {
		const out: WireRecord[] = [];
		for (const model of SEALED_MODELS) {
			const spec: SealedTable = SEALED_TABLES[model];
			const where =
				spec.owner === "user"
					? { userId: ledger.userId }
					: spec.owner === "creator"
						? { id: ledger.bookId }
						: { bookId: ledger.bookId };
			for (const row of await delegate(tx, model).findMany({ where }))
				out.push({ table: model, row: toWireRow(model, row) });
		}
		return out;
	});

/** The person's own links, read off the stored rows as turning protection on does. */
async function ownLinks(ledger: ParityLedger): Promise<WireRecord[]> {
	const { userId, categoryIds, envelopeIds } = ledger;
	const where: Record<SealedColumnsModel, Row> = {
		User: { id: userId },
		SharedTransaction: { categoryId: { in: categoryIds } },
		SplitParticipant: { categoryId: { in: categoryIds } },
		ProjectParticipant: { budgetEnvelopeId: { in: envelopeIds } },
		Settlement: { forgiveEnvelopeId: { in: envelopeIds } },
	};
	const out: WireRecord[] = [];
	for (const model of SEALED_COLUMNS_MODELS)
		for (const row of await delegate(adminDb, model).findMany({
			where: where[model],
		})) {
			const link = sharedLinkOf(model, row);
			if (link) out.push(link);
		}
	return out;
}

interface Parts {
	personal: WireRecord[];
	shared: SharedRow[];
	links: WireRecord[];
	rates: Row[];
}

/** The in-memory database of a phone that holds these parts. */
function phone(parts: Parts) {
	const device = createDeviceDb();
	const byModel = new Map<string, Row[]>();
	for (const { table, row } of [
		...parts.personal,
		...withSharedLinks(parts.shared, parts.links),
	])
		byModel.set(table, [...(byModel.get(table) ?? []), row]);
	byModel.set("ExchangeRate", parts.rates);
	for (const [model, rows] of byModel) device.load(model, rows);
	const db = device.db as unknown as Db;
	registerClient(db, () => ({ client: db, ready: async () => {} }));
	return db;
}

async function answers(db: unknown, userId: string, timeZone: string) {
	const log: Entry[] = [];
	const principal = {
		kind: "mobile",
		userId,
		role: "USER",
		scopes: [],
		sessionScopes: [],
		tokenId: "t",
		expiresAt: null,
		clientId: null,
		protected: false,
	};
	const context = { headers: new Headers(), user: { db, timeZone, principal } };
	const call = runnerOf(routers, context, log);
	for (const [route, input] of CALLS) await call(route, input);
	return log.map(({ route, input, body, error }) => ({
		route: `${route} ${JSON.stringify(input) ?? ""}`,
		body,
		error,
	}));
}

/** The phone's answers, and how many statements reached Postgres meanwhile. */
async function phoneAnswers(parts: Parts, userId: string, timeZone: string) {
	const db = phone(parts);
	const query = vi.spyOn(pg.Client.prototype, "query");
	onPhone.db = db;
	try {
		const given = await answers(db, userId, timeZone);
		return { given, statements: query.mock.calls.length };
	} finally {
		onPhone.db = null;
		query.mockRestore();
	}
}

const PROFILES = [
	"ARS home, alias zone, official default",
	"JPY home, month from the 15th",
] as const;

describe.each(PROFILES)("P33: %s", (name) => {
	const profile = P13_PROFILES[name] as LedgerProfile;
	const zone = profile.timeZone as string;
	let ledger: ParityLedger;
	let parts: Parts;
	let server: Awaited<ReturnType<typeof answers>>;

	beforeAll(async () => {
		await seedRates();
		await seedParityRates(7);
		ledger = await seedParityLedger({
			seed: 7,
			size: SMALL_SIZE,
			profile,
			clocks: [CLOCK],
		});
		await seedRest(ledger);
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(CLOCK);
		const scoped = createUserScopedDb(ledger.userId);
		// The server answers first: a first read freezes values and closes months,
		// and the phone is handed what is stored after that.
		server = await answers(scoped, ledger.userId, zone);
		parts = {
			personal: throughJson(await personalRows(ledger)),
			shared: throughJson(await readSharedRows(scoped, ledger.userId)),
			links: throughJson(await ownLinks(ledger)),
			rates: (await adminDb.exchangeRate.findMany()) as unknown as Row[],
		};
	}, 120_000);
	afterAll(() => {
		vi.useRealTimers();
	});

	it("P33: spending, insights, owed and the budget month equal the server's", async () => {
		expect(server.filter((a) => a.error)).toEqual([]);
		const { given, statements } = await phoneAnswers(
			parts,
			ledger.userId,
			zone,
		);
		expect(statements).toBe(0);
		for (const [i, answer] of server.entries())
			expect(given[i], answer.route).toEqual(answer);
	});

	it("P33: the shared rows and the links are what makes them equal", async () => {
		const differing = async (without: Partial<Parts>) => {
			const { given } = await phoneAnswers(
				{ ...parts, ...without },
				ledger.userId,
				zone,
			);
			return server
				.filter((a, i) => JSON.stringify(a) !== JSON.stringify(given[i]))
				.map((a) => a.route.split(" ")[0]);
		};
		const users = parts.shared.filter((r) => r.table === "User");
		expect(await differing({ shared: users })).toEqual(
			expect.arrayContaining(["figures.read", "budget.owed", "budget.month"]),
		);
		const income = parts.links.filter((l) => l.table === "User");
		expect(parts.links.length).toBeGreaterThan(income.length + 3);
		expect(await differing({ links: income })).toEqual(
			expect.arrayContaining(["figures.insightsSummary", "budget.month"]),
		);
	});

	it("P53: every link comes back on its row after protection takes it off", async () => {
		const back = withSharedLinks(parts.shared, parts.links);
		for (const link of parts.links) {
			const row = back.find(
				(r) => r.table === link.table && r.row.id === link.row.id,
			);
			expect(row?.row, link.table).toMatchObject(link.row);
		}
		expect(new Set(parts.links.map((l) => l.table))).toEqual(
			new Set(SEALED_COLUMNS_MODELS),
		);
	});
});
