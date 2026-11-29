import type { RetrospendClient } from "@retrospend/api-client";
import type { EnvelopeAnswer, EnvelopeOp } from "@retrospend/engine/device";
import { world } from "./harness";

// The fixtures of the press-level tests of the envelope edit sheets (not a
// test itself): the server's calls as jest functions, the device's writes as
// the engine hands them out (each answer scripted by the test), and the
// switches. ARS book. Import `./harness` first.

export const BOOK = "b0000000-0000-4000-8000-000000000001";
export const FOOD = "e-food";
export const ars = (minor: number) => ({ minor, currency: "ARS" });

/** The server's own dry run when the device does not give the answer: it only has to let Save come on. */
const dry = {
	changes: [],
	unchanged: [],
	unavailable: [],
	detail: { result: { envelopes: [] } },
};

/** What the engine answers a set-target with: the answer rows. */
export const targetRows = { changeId: "c", envelopeId: FOOD, version: 5 };

/** What the engine answers an update with: the pool before and after (no money moves), and what was renamed or regrouped. */
export const updateRows = (
	op: Extract<EnvelopeOp, { kind: "updateEnvelope" }>,
) => ({
	envelopeId: FOOD,
	changeId: "c",
	movements: [],
	envelopes: [],
	routed: [],
	left: [],
	toAssign: { before: ars(85_890_000), after: ars(85_890_000) },
	renamed:
		op.body.name === undefined ? null : { from: "Food", to: op.body.name },
	group:
		op.body.groupId === undefined ? null : { from: null, to: op.body.groupId },
	version: 5,
});

const NONE = { kind: "NONE", amount: null, mode: null, dueDate: null } as const;

/**
 * What the engine's month view says the edit changes. A set-target: Food had
 * no target and now refills ARS 25,000.00 (2_500_000) each month, so its need
 * goes 0 to 2_500_000 and the bills still need as much. A rename or a regroup
 * moves none of it.
 */
export const viewOf = (op: EnvelopeOp) =>
	op.kind === "setTarget"
		? {
				envelopeId: FOOD,
				target: {
					before: NONE,
					after: {
						kind: "MONTHLY",
						amount: ars(2_500_000),
						mode: "REFILL",
						dueDate: null,
					},
				},
				need: { before: ars(0), after: ars(2_500_000) },
				billsShort: { before: ars(0), after: ars(2_500_000) },
				incomplete: false,
			}
		: {
				envelopeId: FOOD,
				target: { before: NONE, after: NONE },
				need: { before: ars(0), after: ars(0) },
				billsShort: { before: ars(0), after: ars(0) },
				incomplete: false,
			};

const rowsOf = (op: EnvelopeOp) =>
	op.kind === "setTarget" ? targetRows : updateRows(op);

/** `booked` for `op`: the envelope row before and after at version 4, based on it. */
export const booked = (
	op: EnvelopeOp,
	options: { after?: string } = {},
): EnvelopeAnswer =>
	({
		kind: "booked",
		booked: {
			bookedAt: 1,
			changes: [
				{
					table: "envelopes",
					id: FOOD,
					before: { id: FOOD, bookId: BOOK, version: 4 },
					after: { id: FOOD, bookId: BOOK, version: 5 },
				},
			],
			changed: [],
			base: null,
			envelopeBase: options.after ? { after: options.after } : { version: 4 },
		},
		result: rowsOf(op),
		view: viewOf(op),
	}) as unknown as EnvelopeAnswer;

/** The engine's answer when an edit has nothing to write. */
export const unchanged = (op: EnvelopeOp): EnvelopeAnswer =>
	({
		kind: "unchanged",
		result: rowsOf(op),
	}) as unknown as EnvelopeAnswer;

// A confirmed write's idempotency key is spent for the whole run of a test
// file (useMoneyWrite), so client ids must not start over with each test.
let nextId = 0;

export interface EnvelopeKitOptions {
	/** EXPO_PUBLIC_DEV_DEVICE_ENGINE: an engine runs for this client. */
	dev?: boolean;
	/** features.envelopeEdits of the server. */
	server?: boolean;
}

/**
 * The world of an envelope edit sheet: the api, the device (or none) and the
 * switches. `mockWrites` is the jest.fn the test's `@/data/deviceWrites` mock
 * returns. `bookEnvelopeEdit` answers what `answer.current` says for the op.
 */
export function envelopeEditKit(
	mockWrites: jest.Mock,
	{ dev = true, server = true }: EnvelopeKitOptions = {},
) {
	let version = 5;
	const budget = {
		previewSetTarget: jest.fn(async (..._a: unknown[]) => dry),
		previewUpdateEnvelope: jest.fn(async (..._a: unknown[]) => dry),
		setTarget: jest.fn(async (..._a: unknown[]) => ({
			result: { version: version++ },
			undo: "tok-target",
		})),
		updateEnvelope: jest.fn(async (..._a: unknown[]) => ({
			result: { version: version++ },
			undo: "tok-update",
		})),
		undoChange: jest.fn(async (..._a: unknown[]) => ({
			result: { version: version++ },
			undo: null,
		})),
		undo: jest.fn(async (..._a: unknown[]) => ({ result: {}, redo: null })),
		previewMergeEnvelopes: jest.fn(async (..._a: unknown[]) => dry),
		mergeEnvelopes: jest.fn(async (..._a: unknown[]) => ({
			result: {},
			undo: "tok-merge",
		})),
	};
	const platform = {
		serverInfo: jest.fn(async (..._a: unknown[]) => ({
			features: {
				categoryWrites: true,
				wealthWrites: true,
				budgetMoves: true,
				envelopeEdits: server,
			},
		})),
	};
	const categories = {
		list: jest.fn(async (..._a: unknown[]) => ({
			items: [
				{ id: "c-food", name: "Food", icon: null, tone: 3 },
				{ id: "c-fun", name: "Fun", icon: null, tone: 5 },
			],
		})),
	};
	const answer: { current: (op: EnvelopeOp) => EnvelopeAnswer } = {
		current: () => ({ kind: "online", why: "feature_off" }),
	};
	const writes = {
		// With the server's switch off the engine books nothing: it answers online, or busy (blocked) while an edit of the envelope waits in the outbox.
		bookEnvelopeEdit: jest.fn(
			async (op: EnvelopeOp, gate?: { envelopeEdits: boolean }) => {
				if (gate?.envelopeEdits !== false) return answer.current(op);
				const waiting = (await world.local.outbox.all()).filter(
					(e) => e.targetId === `envelope:${op.body.envelopeId}`,
				);
				if (waiting.some((e) => e.state === "conflict"))
					return { kind: "blocked" } as EnvelopeAnswer;
				if (waiting.length > 0) return { kind: "busy" } as EnvelopeAnswer;
				return { kind: "online", why: "feature_off" } as EnvelopeAnswer;
			},
		),
		discardEnvelopeEdit: jest.fn(async (..._a: unknown[]) => ({ kind: "ok" })),
		overlayEnvelope: jest.fn(async (..._a: unknown[]) => ({ version: 4 })),
		storedEnvelope: jest.fn(async (..._a: unknown[]) => ({ version: 4 })),
		refresh: jest.fn(async () => undefined),
		pullsBegun: () => 1,
	};
	world.nextId = () =>
		`00000000-0000-4000-8000-${String(++nextId).padStart(12, "0")}`;
	world.api = {
		budget,
		platform,
		categories,
	} as unknown as RetrospendClient;
	mockWrites.mockReturnValue(dev ? writes : null);
	return { budget, platform, writes, answer, outbox: world.local.outbox };
}
