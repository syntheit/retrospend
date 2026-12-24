/**
 * P33: own shares count on the phone as they did on the server. An account is
 * seeded with rows everywhere (parity ledger plus seed-rest), then taken apart
 * the way protection does: its personal rows in wire form, its shared rows as
 * GET /sync/shared-rows gives them (no category, no envelope), and its links
 * as sealed records. The three go into the in-memory database
 * (packages/device-db), and the server's own v1 handlers answer the same calls
 * over it and over Postgres.
 *
 * The phone's side is its own copy of the server's modules over a DeviceDb
 * (device-side.ts). The test also counts the statements that reach Postgres
 * while it answers: one would mean the server was compared with itself.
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
import { userTransaction } from "~/server/db-tx";
import { readSharedRows } from "~/server/services/sync/shared-rows";
import { type FullRow, fullRow } from "@retrospend/device-db";
import { type DeviceSide, deviceSide } from "../device-db/device-side";
import { routers } from "../device-db/routers";
import { type Answer, callerOf, type Routers } from "../device-db/run-route";
import { type LedgerProfile, P13_PROFILES, seedRates } from "../device-ledger";
import { adminDb } from "../pg-harness";
import { type ParityLedger, SMALL_SIZE, seedParityLedger } from "./ledger";
import { seedParityRates } from "./rates";
import { seedRest } from "./seed-rest";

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
	["needs-you.list", {}],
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
		SplitParticipant: { participantType: "user", participantId: userId },
		ProjectParticipant: { participantType: "user", participantId: userId },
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
	rates: FullRow[];
}

const asFull = ({ table, row }: { table: string; row: Row }): FullRow => ({
	table,
	id: String(row.id),
	row,
});

async function answers(
	side: Routers,
	db: unknown,
	userId: string,
	timeZone: string,
) {
	const log: Answer[] = [];
	const call = callerOf(side, { db, timeZone, userId }, log);
	for (const [route, input] of CALLS) await call(route, input);
	return log.map(({ route, input, body, refused, stack }) => ({
		route: `${route} ${JSON.stringify(input)}`,
		body,
		...(refused && { refused, stack }),
	}));
}

/** The phone's answers over these parts, and how many statements reached Postgres meanwhile. */
async function phoneAnswers(
	side: DeviceSide,
	parts: Parts,
	userId: string,
	timeZone: string,
) {
	const empty = side.db.begin();
	const query = vi.spyOn(pg.Client.prototype, "query");
	try {
		side.db.load([
			...parts.personal.map(asFull),
			...withSharedLinks(parts.shared, parts.links).map(asFull),
			...parts.rates,
		]);
		const given = await answers(
			side.routers,
			side.db.client,
			userId,
			timeZone,
		);
		return { given, statements: query.mock.calls.length };
	} finally {
		query.mockRestore();
		side.db.rollback(empty);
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
	let side: DeviceSide;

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
		server = await answers(routers, scoped, ledger.userId, zone);
		parts = {
			personal: throughJson(await personalRows(ledger)),
			shared: throughJson(await readSharedRows(scoped, ledger.userId)),
			links: throughJson(await ownLinks(ledger)),
			rates: (await adminDb.exchangeRate.findMany()).map((r) =>
				fullRow("ExchangeRate", { ...r }),
			),
		};
		side = await deviceSide();
	}, 120_000);
	afterAll(() => {
		vi.useRealTimers();
	});

	it("P33: spending, insights, owed and the budget month equal the server's", async () => {
		expect(server.filter((a) => "refused" in a)).toEqual([]);
		const { given, statements } = await phoneAnswers(
			side,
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
				side,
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
