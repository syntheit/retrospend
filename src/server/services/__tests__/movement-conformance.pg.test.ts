/**
 * The device's movement writes (packages/engine/src/movement-write-local.ts)
 * against the server's, on a real Postgres. Each step runs through the real
 * v1 route, and through the engine on a device store read back from the same
 * database as it was before the route; then
 *   - the ledger rows must be equal on every column the engine keeps,
 *   - the answer must be equal: each moved envelope's Left before and after
 *     and To assign before and after (RC-5), held to hand-derived values,
 *   - the figures a movement moves must read the same on both sides,
 *   - a refusal must carry the server's words, its stable reason, and
 *     availableMinor on a cap, and write nothing on either side.
 *
 * The worlds are the PR0 ones (movement-characterization-fixture.ts): ARS
 * home with blue 1 USD = 1,545 ARS, clock 2026-11-14T15:00Z (Buenos Aires),
 * the month starting on the 5th, starting money ARS 1,000,000.00, Dining
 * spent 70,900.00 (ARS 40,000 plus USD 20 at blue 1,545). Amounts below are
 * minor units of the book currency (ARS cents, JPY yen, KWD fils).
 *
 *   start (Save first)           To assign 100_000_000, Dining Left -7_090_000
 *   assign +10_000_000 Dining    To assign  90_000_000, Dining Left  2_910_000
 *   SET Dining 5_000_000         delta -5_000_000, SET is not capped this
 *                                month (B5): To assign 95_000_000, Dining -2_090_000
 *   next month (202612) Dining carries this month's Left: after +10_000_000
 *   this month and +1_000_000 next month its Left there is 3_910_000, but
 *   only min(Left, assigned there, To assign gave there) = 1_000_000 goes back.
 */
import { BUDGET_REASON_OF } from "@retrospend/api-contract/errors";
import {
	EnvelopeCapError,
	EnvelopeError,
	type EnvelopeErrorCode,
} from "@retrospend/domain/envelope/errors";
import { fromMinor } from "@retrospend/domain/envelope/units";
import { currencyDecimals } from "@retrospend/domain/money";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mobileFrom } from "~/server/api/v1/budget/__tests__/fixtures";
import {
	arsWorld,
	figures,
	installRates,
	NEXT,
	NOW,
	THIS,
	uuid,
	type World,
} from "~/server/api/v1/budget/__tests__/movement-characterization-fixture";
import { call } from "~/server/api/v1/core/__tests__/harness";
import {
	assignEnvelopes,
	coverEnvelope,
	moveMoney,
} from "~/server/services/envelope/movement.mutation";
import { engineStoreOf } from "~/test/engine-store";
import { deviceReadFrom, expectSame, serverRead } from "~/test/parity/compare";
import { adminDb } from "~/test/pg-harness";
// The root app does not depend on the engine package; its cases are plain data and code.
import {
	answerMovement,
	type MovementOp,
	movementPlanOf,
} from "../../../../packages/engine/src/device/movement-book";
import type { PendingEntry } from "../../../../packages/engine/src/device/pending";
import { sameValue } from "../../../../packages/engine/src/equal";
import { LocalDb } from "../../../../packages/engine/src/local-db";
import { differingMovementRows } from "../../../../packages/engine/src/movement-conformance";
import {
	MOVEMENT_ASSIGN_MUTATION,
	MOVEMENT_COVER_MUTATION,
	MOVEMENT_MOVE_MUTATION,
} from "../../../../packages/engine/src/movement-mutations";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

beforeAll(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	await installRates();
	// The setup of a book in another currency needs a rate for its starting balance.
	const date = new Date("2026-10-01T00:00:00.000Z");
	for (const [currency, rate] of [
		["JPY", "150"],
		["KWD", "0.3"],
	] as const)
		await adminDb.exchangeRate.upsert({
			where: { date_currency_type: { date, currency, type: "official" } },
			create: { date, currency, type: "official", rate },
			update: { rate },
		});
});
afterAll(() => {
	vi.useRealTimers();
});

const LAST = 202610;
const FAR = 202701;
const GHOST = "00000000-0000-4000-8000-000000000000";

type Names = Record<string, [before: number, after: number]>;

type Expectation =
	| {
			/** [Left before, Left after] of each envelope the write moved, by name, and the pool. */
			lefts: Names;
			toAssign: [number, number];
	  }
	| {
			refuse: {
				code: EnvelopeErrorCode;
				availableMinor?: number;
			};
	  };

interface Step {
	/** The instant the write runs at; the default world's clock when absent. */
	now?: string;
	op: (w: World, currency: string) => MovementOp;
	expect: Expectation;
}

interface Vector {
	name: string;
	world: Parameters<typeof arsWorld>[0];
	/** What the world holds before the first step, held to the server's own figures. */
	start?: { notPlannedYet: number; left: number };
	steps: Step[];
}

const text = (minor: number, currency: string) =>
	fromMinor(minor, currency).toFixed(currencyDecimals(currency));

const id = (w: World, name: string) => w.ids[name] as string;

/** The v1 bodies, with amounts as decimal text in the book's currency. */
const assign =
	(
		name: string,
		minor: number,
		o: { month?: number; mode?: "add" | "set"; envelopeId?: string } = {},
	) =>
	(w: World, currency: string): MovementOp => ({
		kind: "assign",
		body: {
			batchId: uuid(),
			month: o.month ?? THIS,
			mode: o.mode ?? "add",
			items: [
				{
					id: uuid(),
					envelopeId: o.envelopeId ?? id(w, name),
					amount: text(minor, currency),
				},
			],
		},
	});

const move =
	(
		from: string | null,
		to: string | null,
		minor: number,
		kind: "MOVE" | "COVER" | "UNASSIGN" = "MOVE",
		month = THIS,
	) =>
	(w: World, currency: string): MovementOp => ({
		kind: "move",
		body: {
			id: uuid(),
			month,
			from: from ? id(w, from) : null,
			to: to ? id(w, to) : null,
			amount: text(minor, currency),
			kind,
		},
	});

const cover =
	(name: string, from: string | null, minor: number, month = THIS) =>
	(w: World, currency: string): MovementOp => ({
		kind: "cover",
		body: {
			id: uuid(),
			month,
			envelopeId: id(w, name),
			from: from ? id(w, from) : null,
			amount: text(minor, currency),
		},
	});

const done = (lefts: Names, toAssign: [number, number]): Expectation => ({
	lefts,
	toAssign,
});
const refuse = (
	code: EnvelopeErrorCode,
	availableMinor?: number,
): Expectation => ({
	refuse: { code, ...(availableMinor === undefined ? {} : { availableMinor }) },
});

const TEN_MILLION = 10_000_000;

const vectors: Vector[] = [
	{
		name: "ARS blue: assign add to Dining, set below it (B5), move, cover from an envelope",
		world: {},
		start: { notPlannedYet: 100_000_000, left: -7_090_000 },
		steps: [
			{
				op: assign("Dining", TEN_MILLION),
				expect: done(
					{ Dining: [-7_090_000, 2_910_000] },
					[100_000_000, 90_000_000],
				),
			},
			// SET 5,000,000 after +10,000,000: delta -5,000,000, not capped this month, Left goes negative.
			{
				op: assign("Dining", 5_000_000, { mode: "set" }),
				expect: done(
					{ Dining: [2_910_000, -2_090_000] },
					[90_000_000, 95_000_000],
				),
			},
			{
				op: assign("Rent", TEN_MILLION),
				expect: done({ Rent: [0, TEN_MILLION] }, [95_000_000, 85_000_000]),
			},
			// Rent holds 10,000,000: move 2,000,000 to Spending (pool unchanged).
			{
				op: move("Rent", "Spending", 2_000_000),
				expect: done(
					{ Rent: [TEN_MILLION, 8_000_000], Spending: [0, 2_000_000] },
					[85_000_000, 85_000_000],
				),
			},
			// Cover Dining (-2,090,000) with 2,090,000 from Rent: Rent 8,000,000 to 5,910,000.
			{
				op: cover("Dining", "Rent", 2_090_000),
				expect: done(
					{ Rent: [8_000_000, 5_910_000], Dining: [-2_090_000, 0] },
					[85_000_000, 85_000_000],
				),
			},
		],
	},
	{
		name: "ARS blue: cover from To assign, and the caps (take back, UNASSIGN)",
		world: {},
		steps: [
			// Cover the whole overspend from the pool: no cap on the pool (PR0 finding 7).
			{
				op: cover("Dining", null, 7_090_000),
				expect: done({ Dining: [-7_090_000, 0] }, [100_000_000, 92_910_000]),
			},
			{
				op: assign("Dining", TEN_MILLION),
				expect: done({ Dining: [0, TEN_MILLION] }, [92_910_000, 82_910_000]),
			},
			// Take back more than Left: capped at what the envelope holds.
			{
				op: assign("Dining", -12_000_000),
				expect: refuse("OVER_CAP", TEN_MILLION),
			},
			{
				op: move("Dining", null, 10_000_001, "UNASSIGN"),
				expect: refuse("OVER_CAP", TEN_MILLION),
			},
			// Exactly what it holds goes back.
			{
				op: assign("Dining", -TEN_MILLION),
				expect: done({ Dining: [TEN_MILLION, 0] }, [82_910_000, 92_910_000]),
			},
			// A MOVE out of an envelope that holds nothing is capped at 0.
			{
				op: move("Dining", "Rent", 1),
				expect: refuse("OVER_CAP", 0),
			},
		],
	},
	{
		name: "ARS blue: next month take back is capped at what was assigned there",
		world: {},
		steps: [
			{
				op: assign("Dining", TEN_MILLION),
				expect: done(
					{ Dining: [-7_090_000, 2_910_000] },
					[100_000_000, 90_000_000],
				),
			},
			// Next month: Left carries this month's 2,910_000, plus 1,000,000 assigned there.
			{
				op: assign("Dining", 1_000_000, { month: NEXT }),
				expect: done(
					{ Dining: [2_910_000, 3_910_000] },
					[90_000_000, 89_000_000],
				),
			},
			// Left there is 3,910,000, but only 1,000,000 was assigned there.
			{
				op: assign("Dining", -2_000_000, { month: NEXT }),
				expect: refuse("OVER_CAP", 1_000_000),
			},
			{
				op: move("Dining", null, 1_000_001, "UNASSIGN", NEXT),
				expect: refuse("OVER_CAP", 1_000_000),
			},
			{
				op: assign("Dining", -1_000_000, { month: NEXT }),
				expect: done(
					{ Dining: [3_910_000, 2_910_000] },
					[89_000_000, 90_000_000],
				),
			},
		],
	},
	{
		name: "ARS blue: months and envelopes refused in the server's order",
		world: {},
		steps: [
			// A closed month beats an unknown envelope.
			{
				op: assign("Dining", 1, { month: LAST, envelopeId: GHOST }),
				expect: refuse("MONTH_CLOSED"),
			},
			{
				op: assign("Dining", 1, { month: LAST }),
				expect: refuse("MONTH_CLOSED"),
			},
			{
				op: move("Dining", "Rent", 1, "MOVE", LAST),
				expect: refuse("MONTH_CLOSED"),
			},
			{
				op: cover("Dining", null, 1, LAST),
				expect: refuse("MONTH_CLOSED"),
			},
			{
				op: assign("Dining", 1, { month: FAR }),
				expect: refuse("INVALID"),
			},
			{
				op: assign("Dining", 1, { envelopeId: GHOST }),
				expect: refuse("NOT_FOUND"),
			},
			{
				op: move("Dining", "Dining", 1),
				expect: refuse("INVALID"),
			},
			{
				op: move(null, "Dining", 1, "UNASSIGN"),
				expect: refuse("INVALID"),
			},
			{
				op: move("Dining", null, 1, "COVER"),
				expect: refuse("INVALID"),
			},
			{
				op: move(null, "Dining", 1, "MOVE"),
				expect: refuse("INVALID"),
			},
			{
				op: (w, c) => ({
					kind: "move",
					body: {
						id: uuid(),
						month: THIS,
						from: GHOST,
						to: id(w, "Dining"),
						amount: text(1, c),
						kind: "MOVE",
					},
				}),
				expect: refuse("NOT_FOUND"),
			},
		],
	},
	{
		name: "Flex book (the setup funds Rent and Dining): assign, take back capped, cover",
		world: { style: "FLEX" },
		// Flex assigns the targets at setup: Rent 500.00 (50_000) and Dining 200.00 (20_000).
		start: { notPlannedYet: 99_930_000, left: -7_070_000 },
		steps: [
			{
				op: assign("Dining", TEN_MILLION),
				expect: done(
					{ Dining: [-7_070_000, 2_930_000] },
					[99_930_000, 89_930_000],
				),
			},
			{
				op: assign("Dining", -3_000_000),
				expect: refuse("OVER_CAP", 2_930_000),
			},
			{
				op: cover("Dining", "Rent", 50_000),
				expect: done(
					{ Rent: [50_000, 0], Dining: [2_930_000, 2_980_000] },
					[89_930_000, 89_930_000],
				),
			},
		],
	},
	{
		name: "Every peso book: assign to the pool's envelopes and move between them",
		world: { style: "EVERY_DOLLAR" },
		start: { notPlannedYet: 99_930_000, left: -7_070_000 },
		steps: [
			{
				op: assign("Spending", TEN_MILLION),
				expect: done({ Spending: [0, TEN_MILLION] }, [99_930_000, 89_930_000]),
			},
			{
				op: move("Spending", "Dining", 7_070_000),
				expect: done(
					{ Spending: [TEN_MILLION, 2_930_000], Dining: [-7_070_000, 0] },
					[89_930_000, 89_930_000],
				),
			},
			{
				op: move("Spending", "Dining", 2_930_001),
				expect: refuse("OVER_CAP", 2_930_000),
			},
		],
	},
	{
		name: "start day 15: the month turns on the 15th in the book's zone",
		// Nov 14 15:00Z is Nov 14 12:00 in Buenos Aires: the budget month that began Oct 15 (202610) is current.
		// Dining's spending of Nov 6 and 7 is in 202610: Left -7,090,000. An overspend does not carry.
		world: { startDay: 15 },
		steps: [
			{
				op: assign("Dining", 1_000_000, { month: 202610 }),
				expect: done(
					{ Dining: [-7_090_000, -6_090_000] },
					[100_000_000, 99_000_000],
				),
			},
			// 202611 is next month now (the overspend does not carry), 202609 is closed, 202612 is two months out.
			{
				op: assign("Dining", 1_000_000, { month: 202611 }),
				expect: done({ Dining: [0, 1_000_000] }, [99_000_000, 98_000_000]),
			},
			{
				op: assign("Dining", 1, { month: 202609 }),
				expect: refuse("MONTH_CLOSED"),
			},
			{
				op: assign("Dining", 1, { month: 202612 }),
				expect: refuse("INVALID"),
			},
			// Nov 15 03:00Z is Nov 15 00:00 in Buenos Aires: 202611 is current, 202610 closed, 202612 next.
			// To assign now also pays Dining's closed overspend: 98,000,000 - 6,090,000 = 91,910,000.
			{
				now: "2026-11-15T03:00:00Z",
				op: assign("Dining", 1, { month: 202610 }),
				expect: refuse("MONTH_CLOSED"),
			},
			{
				now: "2026-11-15T03:00:00Z",
				op: assign("Dining", 1, { month: 202612 }),
				expect: done(
					{ Dining: [1_000_000, 1_000_001] },
					[91_910_000, 91_909_999],
				),
			},
		],
	},
	{
		name: "JPY book (no decimals)",
		world: { currency: "JPY", startingMinor: 1_000_000, spend: false },
		start: { notPlannedYet: 1_000_000, left: 0 },
		steps: [
			{
				op: assign("Dining", 100_000),
				expect: done({ Dining: [0, 100_000] }, [1_000_000, 900_000]),
			},
			{
				op: move("Dining", "Rent", 30_000),
				expect: done(
					{ Dining: [100_000, 70_000], Rent: [0, 30_000] },
					[900_000, 900_000],
				),
			},
			{
				op: move("Dining", "Rent", 70_001),
				expect: refuse("OVER_CAP", 70_000),
			},
		],
	},
	{
		name: "KWD book (three decimals)",
		world: { currency: "KWD", startingMinor: 1_000_000, spend: false },
		start: { notPlannedYet: 1_000_000, left: 0 },
		steps: [
			// KWD 1.500
			{
				op: assign("Dining", 1_500),
				expect: done({ Dining: [0, 1_500] }, [1_000_000, 998_500]),
			},
			{
				op: assign("Dining", 2_500, { mode: "set" }),
				expect: done({ Dining: [1_500, 2_500] }, [998_500, 997_500]),
			},
			{
				op: assign("Dining", -2_501),
				expect: refuse("OVER_CAP", 2_500),
			},
		],
	},
];

interface Outcome {
	ok: boolean;
	status: number;
	json: Record<string, unknown>;
}

const PATH = {
	assign: "/budget/assign",
	move: "/budget/move",
	cover: "/budget/cover",
} as const;

let ips = 0;

async function post(w: World, op: MovementOp): Promise<Outcome> {
	const headers = await mobileFrom(`198.51.100.${100 + (ips++ % 100)}`)(
		w.userId,
	);
	const res = await call(PATH[op.kind], {
		method: "POST",
		headers,
		body: op.body,
		idempotent: true,
	});
	const json = JSON.parse(await res.text()) as Record<string, unknown>;
	return { ok: res.ok, status: res.status, json };
}

/** An answer without the stamps each side makes for itself. */
const answerOf = (r: {
	movements: readonly { createdAt?: unknown }[];
	envelopes: unknown;
	toAssign: unknown;
}) => ({
	movements: r.movements.map(({ createdAt: _at, ...row }) => row),
	envelopes: r.envelopes,
	toAssign: r.toAssign,
});

const FIGURES = ["budget.notPlannedYet", "budget.leftToSpend", "envelope.left"];

async function runStep(w: World, currency: string, step: Step) {
	const now = new Date(step.now ?? NOW.toISOString());
	vi.setSystemTime(now);
	const op = step.op(w, currency);
	const device = await engineStoreOf(w.userId, { budget: true });
	const before = Object.fromEntries(
		device
			.snapshot()
			.list("budgetMovements")
			.map((r) => [r.id, r]),
	);
	const plan = movementPlanOf(op, { userId: w.userId, now });
	const db = new LocalDb(device);
	const deviceOutcome = await db.write(plan.id, plan.write).then(
		(value) => ({ ok: true as const, value }),
		(error: unknown) => ({ ok: false as const, error }),
	);
	const sent = await post(w, op);
	const after = await engineStoreOf(w.userId, { budget: true });
	const want = step.expect;

	if ("refuse" in want) {
		expect(sent.ok, JSON.stringify(sent.json)).toBe(false);
		expect(deviceOutcome.ok).toBe(false);
		const error = (deviceOutcome as { error: unknown }).error as {
			name: string;
			message: string;
			code: EnvelopeErrorCode;
			availableMinor?: number;
		};
		// Only the movement cap is an EnvelopeCapError, the one error that carries availableMinor.
		expect(error).toBeInstanceOf(EnvelopeError);
		expect(error instanceof EnvelopeCapError).toBe(
			want.refuse.availableMinor !== undefined,
		);
		expect(error.code).toBe(want.refuse.code);
		expect(error.availableMinor).toBe(want.refuse.availableMinor);
		// The server's words, its stable reason, and availableMinor on a cap.
		expect(error.message).toBe(sent.json.detail);
		expect(BUDGET_REASON_OF[error.code]).toBe(sent.json.reason);
		expect(sent.json.availableMinor).toBe(want.refuse.availableMinor);
		// A refusal writes nothing on either side.
		expect(
			sameValue(
				Object.fromEntries(
					device
						.snapshot()
						.list("budgetMovements")
						.map((r) => [r.id, r]),
				),
				before,
			),
		).toBe(true);
		expect(differingMovementRows(device, after)).toEqual([]);
		return;
	}

	expect(sent.ok, JSON.stringify(sent.json)).toBe(true);
	if (!deviceOutcome.ok) throw deviceOutcome.error;
	const got = deviceOutcome.value.value;
	const server = sent.json.result as typeof got;
	// The ledger rows, column by column.
	expect(differingMovementRows(device, after)).toEqual([]);
	// The answer (RC-5), equal to the server's and to the hand-derived values.
	expect(answerOf(got)).toEqual(answerOf(server));
	const named = Object.fromEntries(
		got.envelopes.map((e) => {
			const name = Object.entries(w.ids).find(([, v]) => v === e.id)?.[0];
			return [name, [e.before.minor, e.after.minor]];
		}),
	);
	expect(named).toEqual(want.lefts);
	expect([got.toAssign.before.minor, got.toAssign.after.minor]).toEqual(
		want.toAssign,
	);
	// The figures a movement moves read the same on both sides.
	for (const envelopeId of [w.ids.Dining, w.ids.Rent] as string[]) {
		const narrowing = { envelopeId };
		expectSame(
			await deviceReadFrom(device, w.userId, FIGURES, narrowing, () => now),
			await serverRead(w.userId, FIGURES, narrowing),
			FIGURES,
		);
	}
}

describe("movement conformance (server and device, real Postgres)", () => {
	for (const vector of vectors)
		it(vector.name, async () => {
			const w = await arsWorld(vector.world);
			const currency = vector.world?.currency ?? "ARS";
			if (vector.start) {
				const start = await figures(w);
				expect(start.notPlannedYet).toBe(vector.start.notPlannedYet);
				expect(start.left).toBe(vector.start.left);
			}
			for (const step of vector.steps) await runStep(w, currency, step);
		}, 120_000);
});

describe("a retry and a reused id answer as the server does", () => {
	it("the same ids again replay (no rows, Left before equals after); the same id with another amount is ID_REUSED", async () => {
		const w = await arsWorld({});
		const first = assign("Dining", TEN_MILLION)(w, "ARS");
		const sentFirst = await post(w, first);
		expect(sentFirst.ok).toBe(true);
		const now = NOW;
		const device = await engineStoreOf(w.userId, { budget: true });
		const run = (op: MovementOp) => {
			const plan = movementPlanOf(op, { userId: w.userId, now });
			return new LocalDb(device).write(plan.id, plan.write).then(
				(v) => ({ ok: true as const, value: v.value }),
				(error: unknown) => ({ ok: false as const, error }),
			);
		};
		// The same write again: both sides replay the first answer.
		const again = await post(w, first);
		expect(again.ok).toBe(true);
		const replayed = await run(first);
		expect(replayed.ok).toBe(true);
		if (!replayed.ok) return;
		expect(answerOf(replayed.value)).toEqual(
			answerOf((again.json.result as typeof replayed.value) ?? replayed.value),
		);
		expect(replayed.value.envelopes[0]?.before).toEqual(
			replayed.value.envelopes[0]?.after,
		);
		expect(replayed.value.toAssign.before).toEqual(
			replayed.value.toAssign.after,
		);
		expect(
			differingMovementRows(device, await engineStoreOf(w.userId)),
		).toEqual([]);
		// The same batch and item ids with another amount.
		if (first.kind !== "assign") throw new Error("assign expected");
		const other: MovementOp = {
			kind: "assign",
			body: {
				...first.body,
				items: first.body.items.map((i) => ({ ...i, amount: "100000.01" })),
			},
		};
		const refusedOnServer = await post(w, other);
		expect(refusedOnServer.ok).toBe(false);
		const refusedOnDevice = await run(other);
		expect(refusedOnDevice.ok).toBe(false);
		const error = (
			refusedOnDevice as { error: { code: string; message: string } }
		).error;
		expect(error.code).toBe("ID_REUSED");
		expect(error.message).toBe(refusedOnServer.json.detail);
		expect(BUDGET_REASON_OF.ID_REUSED).toBe(refusedOnServer.json.reason);
	}, 120_000);

	it("a zero-delta SET writes no rows on either side", async () => {
		const w = await arsWorld({});
		const set = assign("Dining", 0, { mode: "set" })(w, "ARS");
		const device = await engineStoreOf(w.userId, { budget: true });
		const plan = movementPlanOf(set, { userId: w.userId, now: NOW });
		const written = await new LocalDb(device).write(plan.id, plan.write);
		expect(written.value.movements).toEqual([]);
		expect(device.list("budgetMovements")).toEqual([]);
		const sent = await post(w, set);
		expect(sent.ok).toBe(true);
		expect(
			await adminDb.budgetMovement.count({ where: { bookId: w.bookId } }),
		).toBe(0);
	}, 120_000);
});

// A queued SET replays to the Assigned it was asked to reach over the book as a pull
// left it, as v1 computes the delta at send. Hand-derived (ARS minor units):
//   Rent SET to 50_000_000 while Rent holds 0: stored delta +50_000_000. Another device
//   assigns 20_000_000 and the device pulls: v1's delta is +30_000_000, Rent's Left
//   50_000_000, so moving 65_000_000 out is OVER_CAP with available 50_000_000.
//   Reverse: Rent holds 100_000_000, SET to 50_000_000 (stored -50_000_000), another
//   device takes back 60_000_000: v1's delta is +10_000_000, Left 50_000_000, and a
//   30_000_000 move out is accepted (Left 50_000_000 to 20_000_000).
describe("a queued SET after a pull changed Assigned", () => {
	const deps = (
		w: World,
		store: Awaited<ReturnType<typeof engineStoreOf>>,
		entries: PendingEntry[],
	) => ({
		store,
		entries,
		settledPull: 1,
		engineReady: true,
		feature: true,
		userId: w.userId,
		now: NOW,
	});
	const entryOf = (
		op: MovementOp,
		changes: PendingEntry["changes"],
	): PendingEntry => ({
		clientId: "queued-set",
		entity: "budgetMovements",
		targetId: op.kind === "assign" ? op.body.batchId : "x",
		payload: op.body,
		bookedAt: NOW.getTime(),
		changes,
		changed: [],
		parked: false,
	});

	it("refuses the move v1 refuses, with its words and available", async () => {
		const w = await arsWorld({});
		vi.setSystemTime(NOW);
		const set = assign("Rent", 50_000_000, { mode: "set" })(w, "ARS");
		const booked = await answerMovement(
			deps(w, await engineStoreOf(w.userId, { budget: true }), []),
			set,
		);
		if (booked.kind !== "booked") throw new Error(JSON.stringify(booked));
		// Another device assigns 200,000.00 to Rent; this one pulls.
		expect((await post(w, assign("Rent", 20_000_000)(w, "ARS"))).ok).toBe(true);
		const pulled = await engineStoreOf(w.userId, { budget: true });
		const out = move("Rent", "Spending", 65_000_000)(w, "ARS");
		const device = await answerMovement(
			deps(w, pulled, [entryOf(set, booked.booked.changes)]),
			out,
		);
		// The server: the SET sends first, then the move.
		expect((await post(w, set)).ok).toBe(true);
		const sent = await post(w, out);
		expect(sent.ok).toBe(false);
		expect(sent.json.availableMinor).toBe(50_000_000);
		expect(device).toMatchObject({
			kind: "refused",
			code: "OVER_CAP",
			availableMinor: sent.json.availableMinor,
			message: sent.json.detail,
		});
	}, 120_000);

	it("accepts the move v1 accepts, with its answer", async () => {
		const w = await arsWorld({});
		vi.setSystemTime(NOW);
		expect((await post(w, assign("Rent", 100_000_000)(w, "ARS"))).ok).toBe(
			true,
		);
		const set = assign("Rent", 50_000_000, { mode: "set" })(w, "ARS");
		const booked = await answerMovement(
			deps(w, await engineStoreOf(w.userId, { budget: true }), []),
			set,
		);
		if (booked.kind !== "booked") throw new Error(JSON.stringify(booked));
		// Another device takes 600,000.00 back from Rent; this one pulls.
		expect(
			(await post(w, move("Rent", null, 60_000_000, "UNASSIGN")(w, "ARS"))).ok,
		).toBe(true);
		const pulled = await engineStoreOf(w.userId, { budget: true });
		const out = move("Rent", "Spending", 30_000_000)(w, "ARS");
		const device = await answerMovement(
			deps(w, pulled, [entryOf(set, booked.booked.changes)]),
			out,
		);
		expect((await post(w, set)).ok).toBe(true);
		const sent = await post(w, out);
		expect(sent.ok, JSON.stringify(sent.json)).toBe(true);
		if (device.kind !== "booked") throw new Error(JSON.stringify(device));
		expect(answerOf(device.result)).toEqual(
			answerOf(sent.json.result as typeof device.result),
		);
		expect(device.result.envelopes[0]?.before.minor).toBe(50_000_000);
		expect(device.result.envelopes[0]?.after.minor).toBe(20_000_000);
	}, 120_000);
});

describe("the device mutations touch what the server's do", () => {
	it.each([
		["assign", MOVEMENT_ASSIGN_MUTATION, assignEnvelopes],
		["move", MOVEMENT_MOVE_MUTATION, moveMoney],
		["cover", MOVEMENT_COVER_MUTATION, coverEnvelope],
	] as const)("%s: id, figures and scope", (_name, device, server) => {
		expect(device.id).toBe(server.id);
		expect([...device.touches]).toEqual([...server.touches]);
	});

	it("narrow to the same envelope as the server's mutations", () => {
		const body = {
			batchId: uuid(),
			month: THIS,
			mode: "add" as const,
			items: [{ id: uuid(), envelopeId: "env-a", amountMinor: 1 }],
		};
		const deviceBody = {
			...body,
			items: [
				{
					id: body.items[0]?.id as string,
					envelopeId: "env-a",
					amount: "0.01",
				},
			],
			userId: "u",
			now: NOW,
		};
		expect(MOVEMENT_ASSIGN_MUTATION.scope?.(deviceBody)).toEqual(
			assignEnvelopes.scope?.(body),
		);
		const m = {
			id: uuid(),
			month: THIS,
			from: "env-a",
			to: "env-b",
			kind: "MOVE" as const,
		};
		expect(
			MOVEMENT_MOVE_MUTATION.scope?.({
				...m,
				amount: "0.01",
				userId: "u",
				now: NOW,
			}),
		).toEqual(moveMoney.scope?.({ ...m, amountMinor: 1 }));
		const c = { id: uuid(), month: THIS, envelopeId: "env-a", from: null };
		expect(
			MOVEMENT_COVER_MUTATION.scope?.({
				...c,
				amount: "0.01",
				userId: "u",
				now: NOW,
			}),
		).toEqual(coverEnvelope.scope?.({ ...c, amountMinor: 1 }));
	});
});
