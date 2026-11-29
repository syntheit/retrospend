import type { RetrospendClient } from "@retrospend/api-client";
import type { MovementAnswer, MovementOp } from "@retrospend/engine/device";
import { world } from "./harness";

// The fixtures of the press-level tests of the budget move sheets (not a test
// itself): the server's calls as jest functions, the device's writes as the
// engine hands them out (each answer scripted by the test), and the switches.
// ARS book, minor units. Import `./harness` first.

export const BOOK = "b0000000-0000-4000-8000-000000000001";
export const FOOD = "e-food";
export const RENT = "e-rent";
export const MONTH = 202610;

export const ars = (minor: number) => ({ minor, currency: "ARS" });

/** The engine's RC-5 answer: Food's Left and To assign, before and after. */
export const result = (food: [number, number], pool: [number, number]) => ({
	movements: [],
	envelopes: [{ id: FOOD, before: ars(food[0]), after: ars(food[1]) }],
	toAssign: { before: ars(pool[0]), after: ars(pool[1]) },
});

/** `booked` for `op`: one movement row of the book under the op's client id. */
export const booked = (
	op: MovementOp,
	answer: ReturnType<typeof result>,
): MovementAnswer => {
	const id = op.kind === "assign" ? op.body.items[0]?.id : op.body.id;
	return {
		kind: "booked",
		booked: {
			bookedAt: 1,
			changes: [
				{
					table: "budgetMovements",
					id,
					before: null,
					after: { id, bookId: BOOK, month: MONTH },
				},
			],
			changed: [],
			base: null,
		},
		result: answer,
	} as unknown as MovementAnswer;
};

// A confirmed write's idempotency key is spent for the whole run of a test
// file (useMoneyWrite), so client ids must not start over with each test.
let nextId = 0;

export interface MovementKitOptions {
	/** EXPO_PUBLIC_DEV_DEVICE_ENGINE: an engine runs for this client. */
	dev?: boolean;
	/** features.budgetMoves of the server. */
	server?: boolean;
}

/**
 * What the server's own dry run says when the device does not give the
 * answer: Food's Left moves a little, which is all Save needs to come on (the
 * tests that use it never read its figures).
 */
const dry = {
	changes: [],
	unchanged: [],
	unavailable: [],
	detail: {
		result: { envelopes: [{ id: FOOD, before: ars(0), after: ars(100) }] },
	},
};

/**
 * The world of a move sheet: the api, the device (or none) and the switches.
 * `mockWrites` is the jest.fn the test's `@/data/deviceWrites` mock returns.
 * `bookMovement` answers what `answer.current` says for the op it is asked.
 */
export function movementKit(
	mockWrites: jest.Mock,
	{ dev = true, server = true }: MovementKitOptions = {},
) {
	const budget = {
		previewAssign: jest.fn(async (..._a: unknown[]) => dry),
		previewMove: jest.fn(async (..._a: unknown[]) => dry),
		previewCover: jest.fn(async (..._a: unknown[]) => dry),
		assign: jest.fn(async (..._a: unknown[]) => ({
			result: {},
			undo: "tok-assign",
		})),
		move: jest.fn(async (..._a: unknown[]) => ({
			result: {},
			undo: "tok-move",
		})),
		cover: jest.fn(async (..._a: unknown[]) => ({
			result: {},
			undo: "tok-cover",
		})),
		undo: jest.fn(async (..._a: unknown[]) => ({ result: {}, redo: null })),
		undoMovement: jest.fn(async (..._a: unknown[]) => ({ result: {} })),
		coverSources: jest.fn(async (..._a: unknown[]) => ({
			need: ars(7_090_000),
			suggested: { from: null },
			sources: [{ from: null, available: ars(85_890_000), dueDate: null }],
		})),
		month: jest.fn(async (..._a: unknown[]) => null as unknown),
	};
	const platform = {
		serverInfo: jest.fn(async (..._a: unknown[]) => ({
			features: {
				categoryWrites: true,
				wealthWrites: true,
				budgetMoves: server,
			},
		})),
	};
	const answer: { current: (op: MovementOp) => MovementAnswer } = {
		current: () => ({ kind: "online", why: "feature_off" }),
	};
	const writes = {
		bookMovement: jest.fn(async (op: MovementOp, ..._rest: unknown[]) =>
			answer.current(op),
		),
		discardMovement: jest.fn(async (..._a: unknown[]) => ({ kind: "ok" })),
		refresh: jest.fn(async () => undefined),
		pullsBegun: () => 1,
	};
	world.nextId = () =>
		`00000000-0000-4000-8000-${String(++nextId).padStart(12, "0")}`;
	world.api = { budget, platform } as unknown as RetrospendClient;
	mockWrites.mockReturnValue(dev ? writes : null);
	return { budget, platform, writes, answer, outbox: world.local.outbox };
}
