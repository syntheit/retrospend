import { budgetClientIdOf } from "@retrospend/api-client/budget-wire";
import {
	LEAVES_BUDGET_ALONE as ENGINE_LEAVES_BUDGET_ALONE,
	type MovementAnswer,
	type MovementOp,
	movementTargetOf,
} from "@retrospend/engine/device";
import type { DeviceWrites } from "@/data/device-engine";
import { createOutbox } from "@/data/outbox";
import { LEAVES_BUDGET_ALONE } from "@/data/outbox-chain";
import { createMemoryStore } from "@/data/store";
import { parkedFrom, rebases } from "@/features/entry/parked-entry";
import { flushEntries, requeueEntry } from "@/features/entry/queue";
import {
	apiTransport,
	forgetUndoTokens,
	PARKED_NO_BODY,
	PARKED_SERVER_OFF,
	undoFor,
} from "@/features/entry/send";
import { budgetProblem, refusal } from "../../../test/budgetRefusals";
import { takesWrites } from "../../../test/serverFlags";
import {
	finishReplacements,
	type MovementDevice,
	movementOpOf,
	queueMovementOnDevice,
	type Rebooking,
	replaceMovementsOnDevice,
	undoMovementOnDevice,
} from "./deviceMovements";

// A person's assign, move or cover under the dev flag, through the real outbox
// and the real sender, with the engine's answers scripted: what is queued under
// which ids, what is sent and how, what parks it and how, the order, and Undo.
// ARS book, minor units of the book's currency in the engine's result.

const mockWrites = jest.fn();
jest.mock("@/data/deviceWrites", () => ({ deviceWrites: () => mockWrites() }));
let mockNextId = 0;
jest.mock("@/data/ids", () => ({
	newClientId: () =>
		`00000000-0000-4000-8000-${String(++mockNextId).padStart(12, "0")}`,
}));

const BOOK = "b0000000-0000-4000-8000-000000000001";
const TARGET = `budget:${BOOK}`;
const DINING = "d1000000-0000-4000-8000-000000000001";
const RENT = "d1000000-0000-4000-8000-000000000002";
const B1 = "a1000000-0000-4000-8000-000000000001";
const I1 = "a2000000-0000-4000-8000-000000000001";
const M1 = "a3000000-0000-4000-8000-000000000001";
const M2 = "a3000000-0000-4000-8000-000000000002";
const C1 = "a4000000-0000-4000-8000-000000000001";
const EXPENSE = "e7000000-0000-4000-8000-000000000001";
const ACCOUNT = "e8000000-0000-4000-8000-000000000001";
const MONTH = 202611;
// The engine's RC-5 answer, as far as the queue reads it: the book's currency rides in the entry.
const RESULT = {
	marker: "rc5",
	toAssign: {
		before: { minor: 0, currency: "ARS" },
		after: { minor: 0, currency: "ARS" },
	},
} as never;

const assign = (
	batchId = B1,
	itemId = I1,
	amount = "100000.00",
): MovementOp => ({
	kind: "assign",
	body: {
		batchId,
		month: MONTH,
		mode: "add",
		items: [{ id: itemId, envelopeId: DINING, amount }],
	},
});
const move = (id = M1): MovementOp => ({
	kind: "move",
	body: {
		id,
		month: MONTH,
		from: RENT,
		to: DINING,
		amount: "30000.00",
		kind: "MOVE",
	},
});
const cover = (id = C1): MovementOp => ({
	kind: "cover",
	body: {
		id,
		month: MONTH,
		envelopeId: DINING,
		from: null,
		amount: "70900.00",
	},
});

/** The engine's `booked` answer: one movement row of the book under `id`. */
const booked = (id: string): MovementAnswer =>
	({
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
		result: RESULT,
	}) as unknown as MovementAnswer;

function server() {
	const calls: string[] = [];
	const call = (name: string, undo: string | null) =>
		jest.fn(async (..._args: unknown[]) => {
			calls.push(name);
			return { result: {}, undo };
		});
	const budget = {
		assign: call("assign", "t-assign"),
		move: call("move", "t-move"),
		cover: call("cover", "t-cover"),
		undoMovement: call("undo", null),
	};
	const expenses = {
		create: jest.fn(async () => {
			calls.push("expense");
			return { undo: "t-exp", expense: { updatedAt: "v1" } };
		}),
	};
	const accounts = {
		create: jest.fn(async () => {
			calls.push("account");
			return { undo: "t-acc", result: { version: 0 } };
		}),
	};
	return { calls, budget, api: { budget, expenses, accounts } };
}

function deviceWith(
	api: Record<string, unknown>,
	features?: Record<string, boolean>,
) {
	const outbox = createOutbox(createMemoryStore(), "scope");
	const writes = {
		bookMovement: jest.fn(),
		discardMovement: jest.fn(async () => ({ kind: "ok" })),
		refresh: jest.fn(async () => undefined),
		pullsBegun: () => 1,
	};
	mockWrites.mockReturnValue(writes);
	const client = takesWrites(api, {
		categoryWrites: true,
		wealthWrites: true,
		budgetMoves: true,
		...features,
	});
	const device: MovementDevice = {
		api: client,
		outbox,
		writes: writes as unknown as DeviceWrites,
		budgetMoves: true,
	};
	return { device, outbox, writes, client };
}

const flush = (d: ReturnType<typeof deviceWith>) =>
	flushEntries(d.outbox, d.client, apiTransport(d.client));

const queueExpense = (outbox: ReturnType<typeof deviceWith>["outbox"]) =>
	outbox.enqueue({
		clientId: EXPENSE,
		entity: "expenses",
		kind: "create",
		targetId: EXPENSE,
		baseVersion: null,
		payload: { id: EXPENSE, title: "Book" },
	});

beforeEach(() => {
	forgetUndoTokens();
	mockWrites.mockReset();
	mockNextId = 0;
});

describe("queueing and sending a movement", () => {
	it("an assign, a move and a cover each go out under their own client id, in the order queued, and are acked with no version", async () => {
		const s = server();
		const d = deviceWith(s.api);
		d.writes.bookMovement
			.mockResolvedValueOnce(booked(I1))
			.mockResolvedValueOnce(booked(M1))
			.mockResolvedValueOnce(booked(C1));
		const a = await queueMovementOnDevice(d.device, assign(), "Dining");
		const m = await queueMovementOnDevice(d.device, move());
		const c = await queueMovementOnDevice(d.device, cover());
		for (const [out, id] of [
			[a, B1],
			[m, M1],
			[c, C1],
		] as const) {
			expect(out).toMatchObject({
				settled: "synced",
				clientId: id,
				result: RESULT,
			});
		}
		expect(s.calls).toEqual(["assign", "move", "cover"]);
		// The idempotency key is the client id: the batch id of an assign, the id of a move or cover.
		const key = (call: jest.Mock) =>
			(call.mock.calls[0] as unknown[])[1] as { context: unknown };
		expect(key(s.budget.assign).context).toEqual({ idempotencyKey: B1 });
		expect(key(s.budget.move).context).toEqual({ idempotencyKey: M1 });
		expect(key(s.budget.cover).context).toEqual({ idempotencyKey: C1 });
		// The envelope's name rides in the entry for Sync issues and is never sent.
		expect(s.budget.assign.mock.calls[0]?.[0]).toEqual(assign().body);
		expect(s.budget.move.mock.calls[0]?.[0]).toEqual(move().body);
		expect(s.budget.cover.mock.calls[0]?.[0]).toEqual(cover().body);
		const acked = await d.outbox.acked();
		expect(
			acked.map((e) => [
				e.entity,
				e.kind,
				e.clientId,
				e.targetId,
				e.ack.version,
			]),
		).toEqual([
			["budget", "assign", B1, TARGET, null],
			["budget", "move", M1, TARGET, null],
			["budget", "cover", C1, TARGET, null],
		]);
		expect(await d.outbox.all()).toEqual([]);
		expect(acked[0]?.payload).toMatchObject({ title: "Dining" });
		expect(acked[0]?.device?.changes[0]).toMatchObject({
			table: "budgetMovements",
			id: I1,
		});
	});

	it("keeps the entry waiting while the server cannot be reached, and sends it when it can", async () => {
		const s = server();
		const d = deviceWith(s.api);
		s.budget.move.mockRejectedValueOnce(new Error("Network request failed"));
		d.writes.bookMovement.mockResolvedValueOnce(booked(M1));
		expect(await queueMovementOnDevice(d.device, move())).toMatchObject({
			settled: "queued",
			clientId: M1,
			result: RESULT,
		});
		expect((await d.outbox.all())[0]).toMatchObject({
			kind: "move",
			state: "failed",
		});
		expect(await flush(d)).toMatchObject({ sent: 1 });
		expect(s.budget.move).toHaveBeenCalledTimes(2);
		// The same key both times: the second try replays the first if it landed.
		expect(
			s.budget.move.mock.calls.map(
				(c) => (c[1] as { context: unknown }).context,
			),
		).toEqual([{ idempotencyKey: M1 }, { idempotencyKey: M1 }]);
	});

	it("queues nothing for an answer that is not booked, and sends nothing", async () => {
		const s = server();
		const d = deviceWith(s.api);
		const answers: [MovementAnswer, unknown][] = [
			[{ kind: "online", why: "limits" }, { settled: "online" }],
			[{ kind: "busy" }, { settled: "busy" }],
			[{ kind: "blocked" }, { settled: "blocked" }],
			[
				{
					kind: "refused",
					reason: "budget_over_cap",
					code: "OVER_CAP",
					message: "more than the envelope holds",
					availableMinor: 2_910_000,
				},
				{
					settled: "refused",
					reason: "budget_over_cap",
					code: "OVER_CAP",
					message: "more than the envelope holds",
					availableMinor: 2_910_000,
				},
			],
		];
		for (const [answer, expected] of answers) {
			d.writes.bookMovement.mockResolvedValueOnce(answer);
			expect(await queueMovementOnDevice(d.device, move())).toEqual(expected);
		}
		expect(await d.outbox.all()).toEqual([]);
		expect(await d.outbox.acked()).toEqual([]);
		expect(s.calls).toEqual([]);
	});

	it("never queues an unchanged answer (a SET to what the envelope holds), nor a booking with no movement row", async () => {
		const s = server();
		const d = deviceWith(s.api);
		d.writes.bookMovement.mockResolvedValueOnce({
			kind: "unchanged",
			result: RESULT,
		});
		expect(await queueMovementOnDevice(d.device, assign())).toEqual({
			settled: "unchanged",
			result: RESULT,
		});
		// A booked answer whose rows name no movement has nothing to send either.
		d.writes.bookMovement.mockResolvedValueOnce({
			kind: "booked",
			booked: { bookedAt: 1, changes: [], changed: [], base: null },
			result: RESULT,
		});
		expect(await queueMovementOnDevice(d.device, assign())).toMatchObject({
			settled: "unchanged",
		});
		expect(await d.outbox.all()).toEqual([]);
		expect(s.calls).toEqual([]);
	});

	it("never queues a batch, even when the engine would book it", async () => {
		const s = server();
		const d = deviceWith(s.api);
		d.writes.bookMovement.mockResolvedValue(booked(I1));
		const batch: MovementOp = {
			kind: "assign",
			body: {
				batchId: B1,
				month: MONTH,
				mode: "add",
				items: [
					{ id: I1, envelopeId: DINING, amount: "1.00" },
					{ id: M2, envelopeId: RENT, amount: "2.00" },
				],
			},
		};
		expect(await queueMovementOnDevice(d.device, batch)).toEqual({
			settled: "online",
		});
		expect(d.writes.bookMovement).not.toHaveBeenCalled();
		expect(await d.outbox.all()).toEqual([]);
	});

	it("parks an assign entry that is not one item and never sends it: a retry cannot extend a stored batch", async () => {
		const s = server();
		const d = deviceWith(s.api);
		await d.outbox.enqueue({
			clientId: B1,
			entity: "budget",
			kind: "assign",
			targetId: TARGET,
			baseVersion: null,
			payload: {
				batchId: B1,
				month: MONTH,
				mode: "add",
				items: [
					{ id: I1, envelopeId: DINING, amount: "1.00" },
					{ id: M2, envelopeId: RENT, amount: "2.00" },
				],
			},
		});
		expect(await flush(d)).toMatchObject({ sent: 0, conflicts: 1 });
		expect(s.calls).toEqual([]);
		const [entry] = await d.outbox.all();
		expect(entry).toMatchObject({
			state: "conflict",
			lastError: PARKED_NO_BODY,
		});
		expect(parkedFrom(entry as never).retryable).toBe(false);
	});

	it("an entry sent again after a lost answer carries the stored items unchanged", async () => {
		const s = server();
		const d = deviceWith(s.api);
		s.budget.assign.mockRejectedValueOnce(new Error("Network request failed"));
		d.writes.bookMovement.mockResolvedValueOnce(booked(I1));
		await queueMovementOnDevice(d.device, assign());
		await flush(d);
		const [first, second] = s.budget.assign.mock.calls.map((c) => c[0]);
		expect(second).toEqual(first);
		expect((second as { items: unknown[] }).items).toHaveLength(1);
	});
});

describe("a movement the server refuses is parked on its reason", () => {
	it("a cap: parked with what the envelope held, and Try again sends it unchanged", async () => {
		const s = server();
		const d = deviceWith(s.api);
		s.budget.move.mockRejectedValueOnce(
			refusal(400, "budget_over_cap", { availableMinor: 2_910_000 }),
		);
		d.writes.bookMovement.mockResolvedValueOnce(booked(M1));
		expect(await queueMovementOnDevice(d.device, move(), "Rent")).toMatchObject(
			{
				settled: "parked",
				clientId: M1,
				reason: "budget_over_cap",
				availableMinor: 2_910_000,
			},
		);
		const [entry] = await d.outbox.all();
		expect(entry).toMatchObject({
			state: "conflict",
			lastError: "budget_over_cap",
			availableMinor: 2_910_000,
		});
		const parked = parkedFrom(entry as never);
		expect(parked).toMatchObject({
			reason: "budget_over_cap",
			retryable: true,
			availableMinor: 2_910_000,
		});
		expect(rebases(parked)).toBe(false);
		// Try again: back in line, the figure cleared, the same request under the same key.
		await requeueEntry(d.outbox, M1);
		expect((await d.outbox.all())[0]?.availableMinor).toBeUndefined();
		expect(await flush(d)).toMatchObject({ sent: 1 });
		expect(s.budget.move.mock.calls.map((c) => c[0])).toEqual([
			move().body,
			move().body,
		]);
	});

	it("a closed month: parked, and Try again re-previews it in the current month instead of sending it", async () => {
		const s = server();
		const d = deviceWith(s.api);
		s.budget.cover.mockRejectedValueOnce(refusal(400, "budget_month_closed"));
		d.writes.bookMovement.mockResolvedValueOnce(booked(C1));
		await queueMovementOnDevice(d.device, cover(), "Dining");
		const [entry] = await d.outbox.all();
		expect(entry).toMatchObject({
			state: "conflict",
			lastError: "budget_month_closed",
		});
		const parked = parkedFrom(entry as never);
		expect(parked.retryable).toBe(true);
		// The row's Try again asks (a new preview in the new month), never a plain resend.
		expect(rebases(parked)).toBe(true);
		// What the preview starts from: the op the entry was queued as.
		expect(movementOpOf(entry as never)).toEqual(cover());
	});

	it("an id the server holds under other figures: parked, never taken for sent, Discard only", async () => {
		const s = server();
		const d = deviceWith(s.api);
		s.budget.assign.mockRejectedValueOnce(refusal(409, "budget_id_reused"));
		d.writes.bookMovement.mockResolvedValueOnce(booked(I1));
		expect(await queueMovementOnDevice(d.device, assign())).toMatchObject({
			settled: "parked",
			reason: "budget_id_reused",
		});
		// Not acked: the id existing is not an answer to this write.
		expect(await d.outbox.acked()).toEqual([]);
		const [entry] = await d.outbox.all();
		expect(entry).toMatchObject({
			state: "conflict",
			lastError: "budget_id_reused",
		});
		const parked = parkedFrom(entry as never);
		expect(parked.retryable).toBe(false);
		expect(rebases(parked)).toBe(false);
	});

	it("a refusal with no reason (a server before 1.19.0) is parked on its code", async () => {
		const s = server();
		const d = deviceWith(s.api);
		s.budget.move.mockRejectedValueOnce(
			budgetProblem(400, { code: "bad_request" }),
		);
		d.writes.bookMovement.mockResolvedValueOnce(booked(M1));
		expect(await queueMovementOnDevice(d.device, move())).toMatchObject({
			settled: "parked",
			reason: "bad_request",
		});
		expect((await d.outbox.all())[0]?.availableMinor).toBeUndefined();
	});

	it("a parked movement holds the later ones until it is discarded or sent", async () => {
		const s = server();
		const d = deviceWith(s.api);
		s.budget.move.mockRejectedValueOnce(
			refusal(400, "budget_over_cap", { availableMinor: 0 }),
		);
		d.writes.bookMovement
			.mockResolvedValueOnce(booked(M1))
			.mockResolvedValueOnce(booked(C1));
		await queueMovementOnDevice(d.device, move());
		expect(await queueMovementOnDevice(d.device, cover())).toMatchObject({
			settled: "queued",
			clientId: C1,
		});
		expect(await flush(d)).toMatchObject({ sent: 0 });
		expect(s.budget.cover).not.toHaveBeenCalled();
		const [parked, waiting] = await d.outbox.all();
		expect(parked).toMatchObject({ clientId: M1, state: "conflict" });
		expect(waiting).toMatchObject({ clientId: C1, state: "pending" });
		await d.outbox.discard(M1);
		expect(await flush(d)).toMatchObject({ sent: 1 });
		// The refused move answered before anything was recorded; the cover went after it was discarded.
		expect(s.calls).toEqual(["cover"]);
	});
});

describe("a movement is sent after the writes that move the budget ahead of it", () => {
	it("a parked expense holds it; sent, the expense goes first and the movement after", async () => {
		const s = server();
		const d = deviceWith(s.api);
		await queueExpense(d.outbox);
		await d.outbox.markConflict(EXPENSE, "bad_request");
		d.writes.bookMovement.mockResolvedValueOnce(booked(M1));
		expect(await queueMovementOnDevice(d.device, move())).toMatchObject({
			settled: "queued",
		});
		expect(s.calls).toEqual([]);
		await requeueEntry(d.outbox, EXPENSE);
		expect(await flush(d)).toMatchObject({ sent: 2 });
		expect(s.calls).toEqual(["expense", "move"]);
	});

	it("goes when the expense ahead of it is discarded", async () => {
		const s = server();
		const d = deviceWith(s.api);
		await queueExpense(d.outbox);
		await d.outbox.markConflict(EXPENSE, "bad_request");
		d.writes.bookMovement.mockResolvedValueOnce(booked(M1));
		await queueMovementOnDevice(d.device, move());
		await d.outbox.discard(EXPENSE);
		expect(await flush(d)).toMatchObject({ sent: 1 });
		expect(s.calls).toEqual(["move"]);
	});

	it("a write that leaves the budget alone (an account) does not hold it", async () => {
		const s = server();
		const d = deviceWith(s.api);
		await d.outbox.enqueue({
			clientId: ACCOUNT,
			entity: "accounts",
			kind: "create",
			targetId: ACCOUNT,
			baseVersion: null,
			payload: { id: ACCOUNT, name: "Cash" },
		});
		await d.outbox.markConflict(ACCOUNT, "bad_request");
		d.writes.bookMovement.mockResolvedValueOnce(booked(M1));
		expect(await queueMovementOnDevice(d.device, move())).toMatchObject({
			settled: "synced",
		});
		expect(s.calls).toEqual(["move"]);
	});
});

describe("the server's flag", () => {
	it("a movement queued under the flag is parked, and nothing sent, once the server drops it; Try again sends it when it is back", async () => {
		const s = server();
		const d = deviceWith(s.api, { budgetMoves: false });
		d.writes.bookMovement.mockResolvedValueOnce(booked(M1));
		expect(await queueMovementOnDevice(d.device, move())).toMatchObject({
			settled: "parked",
			reason: PARKED_SERVER_OFF,
		});
		expect(s.calls).toEqual([]);
		// The server has it back: a new gate reads it again.
		const back = deviceWith(s.api);
		back.writes.bookMovement.mockResolvedValue(booked(M1));
		await back.outbox.enqueue({
			clientId: M1,
			entity: "budget",
			kind: "move",
			targetId: TARGET,
			baseVersion: null,
			payload: move().body,
		});
		expect(await flush(back)).toMatchObject({ sent: 1 });
		expect(s.calls).toEqual(["move"]);
	});
});

describe("taking a movement back", () => {
	/** A movement queued and held behind a parked expense, so it never began a send. */
	async function unsent(d: ReturnType<typeof deviceWith>, ids: string[]) {
		await queueExpense(d.outbox);
		await d.outbox.markConflict(EXPENSE, "bad_request");
		for (const id of ids) {
			d.writes.bookMovement.mockResolvedValueOnce(booked(id));
			await queueMovementOnDevice(d.device, move(id));
		}
	}

	it("before it is sent, an earlier one is discarded even with a later one queued behind it (they share a target)", async () => {
		const s = server();
		const d = deviceWith(s.api);
		await unsent(d, [M1, M2]);
		expect(await undoMovementOnDevice({ device: d.device, clientId: M1 })).toBe(
			"undone",
		);
		expect(d.writes.discardMovement).toHaveBeenCalledWith(M1);
		expect((await d.outbox.all()).map((e) => e.clientId)).toEqual([
			EXPENSE,
			M2,
		]);
		expect(s.calls).toEqual([]);
	});

	it("is refused, with no request and the entry kept, while a later queued movement depends on it", async () => {
		const s = server();
		const d = deviceWith(s.api);
		await unsent(d, [M1, M2]);
		d.writes.discardMovement.mockResolvedValueOnce({
			kind: "dependent",
			entries: [M2],
		} as never);
		expect(await undoMovementOnDevice({ device: d.device, clientId: M1 })).toBe(
			"failed",
		);
		expect((await d.outbox.all()).map((e) => e.clientId)).toEqual([
			EXPENSE,
			M1,
			M2,
		]);
		expect(s.calls).toEqual([]);
	});

	it("after it is sent, goes to the server by the movement's id, with an id of its own for every undo", async () => {
		const s = server();
		const d = deviceWith(s.api);
		d.writes.bookMovement.mockResolvedValueOnce(booked(M1));
		await queueMovementOnDevice(d.device, move());
		expect(undoFor(M1)?.movement).toEqual({ movementId: M1 });
		d.writes.discardMovement.mockResolvedValue({ kind: "sent" } as never);
		s.budget.undoMovement.mockRejectedValueOnce(
			new Error("Network request failed"),
		);
		expect(await undoMovementOnDevice({ device: d.device, clientId: M1 })).toBe(
			"failed",
		);
		expect(await undoMovementOnDevice({ device: d.device, clientId: M1 })).toBe(
			"undone",
		);
		const [first, second] = s.budget.undoMovement.mock.calls as [
			{ id: string; target: unknown },
			{ context: { idempotencyKey: string } },
		][];
		expect(first?.[0].target).toEqual({ movementId: M1 });
		expect(second?.[0].target).toEqual({ movementId: M1 });
		expect(first?.[0].id).not.toBe(second?.[0].id);
		expect(first?.[1].context.idempotencyKey).toBe(`${M1}-undo-1`);
		expect(second?.[1].context.idempotencyKey).toBe(`${M1}-undo-2`);
		// The sent movement's acked entry is gone: the undo took it.
		expect(await d.outbox.acked()).toEqual([]);
	});

	it("after a restart (no token kept in memory) a sent movement is still undone, from its acked entry", async () => {
		const s = server();
		const d = deviceWith(s.api);
		d.writes.bookMovement.mockResolvedValueOnce(booked(M1));
		await queueMovementOnDevice(d.device, move());
		forgetUndoTokens();
		expect(undoFor(M1)).toBeUndefined();
		d.writes.discardMovement.mockResolvedValue({ kind: "sent" } as never);
		expect(await undoMovementOnDevice({ device: d.device, clientId: M1 })).toBe(
			"undone",
		);
		expect(s.budget.undoMovement.mock.calls[0]?.[0]).toMatchObject({
			target: { movementId: M1 },
		});
		expect(await d.outbox.acked()).toEqual([]);
	});

	it("once a pull has retired the acked entry nothing is left to undo from: it answers failed and sends nothing", async () => {
		const s = server();
		const d = deviceWith(s.api);
		d.writes.bookMovement.mockResolvedValueOnce(booked(M1));
		await queueMovementOnDevice(d.device, move());
		forgetUndoTokens();
		await d.outbox.retire([M1]);
		d.writes.discardMovement.mockResolvedValue({ kind: "unknown" } as never);
		expect(await undoMovementOnDevice({ device: d.device, clientId: M1 })).toBe(
			"failed",
		);
		expect(s.budget.undoMovement).not.toHaveBeenCalled();
	});

	it("a lost answer to an undo is retried as a true replay: same key and same body id when no generation is kept, new key and new id with one", async () => {
		const s = server();
		const d = deviceWith(s.api);
		d.writes.bookMovement.mockResolvedValueOnce(booked(M1));
		await queueMovementOnDevice(d.device, move());
		d.writes.discardMovement.mockResolvedValue({ kind: "sent" } as never);
		// The engine is gone: no generation, so the key is `${clientId}-undo` each time.
		mockWrites.mockReturnValue(null);
		s.budget.undoMovement.mockRejectedValueOnce(
			new Error("Network request failed"),
		);
		expect(await undoMovementOnDevice({ device: d.device, clientId: M1 })).toBe(
			"failed",
		);
		expect(await undoMovementOnDevice({ device: d.device, clientId: M1 })).toBe(
			"undone",
		);
		const calls = s.budget.undoMovement.mock.calls as unknown as [
			{ id: string },
			{ context: { idempotencyKey: string } },
		][];
		expect(calls.map((c) => c[1].context.idempotencyKey)).toEqual([
			`${M1}-undo`,
			`${M1}-undo`,
		]);
		expect(calls[0]?.[0].id).toBe(calls[1]?.[0].id);
	});

	it("an assign is undone by its batch id", async () => {
		const s = server();
		const d = deviceWith(s.api);
		d.writes.bookMovement.mockResolvedValueOnce(booked(I1));
		await queueMovementOnDevice(d.device, assign());
		d.writes.discardMovement.mockResolvedValue({ kind: "sent" } as never);
		expect(await undoMovementOnDevice({ device: d.device, clientId: B1 })).toBe(
			"undone",
		);
		expect(s.budget.undoMovement.mock.calls[0]?.[0]).toMatchObject({
			target: { batchId: B1 },
		});
	});

	it("a movement the server already took back is a done undo, not a failure", async () => {
		const s = server();
		const d = deviceWith(s.api);
		d.writes.bookMovement.mockResolvedValueOnce(booked(M1));
		await queueMovementOnDevice(d.device, move());
		d.writes.discardMovement.mockResolvedValue({ kind: "sent" } as never);
		s.budget.undoMovement.mockRejectedValueOnce(
			refusal(409, "budget_already_undone"),
		);
		expect(await undoMovementOnDevice({ device: d.device, clientId: M1 })).toBe(
			"undone",
		);
	});

	it("a refusal of the server's undo (a closed month) leaves the movement as it is", async () => {
		const s = server();
		const d = deviceWith(s.api);
		d.writes.bookMovement.mockResolvedValueOnce(booked(M1));
		await queueMovementOnDevice(d.device, move());
		d.writes.discardMovement.mockResolvedValue({ kind: "sent" } as never);
		s.budget.undoMovement.mockRejectedValueOnce(
			refusal(400, "budget_month_closed"),
		);
		expect(await undoMovementOnDevice({ device: d.device, clientId: M1 })).toBe(
			"failed",
		);
	});
});

describe("queueing in place of parked entries", () => {
	/** A move the server refused for its closed month: parked. */
	async function parkedMove() {
		const s = server();
		const d = deviceWith(s.api);
		d.writes.bookMovement.mockResolvedValueOnce(booked(M1));
		s.budget.move.mockRejectedValueOnce(refusal(400, "budget_month_closed"));
		expect(
			await queueMovementOnDevice(d.device, move(), "Dining"),
		).toMatchObject({ settled: "parked", reason: "budget_month_closed" });
		return { s, d };
	}
	/** A second entry parked for the same reason (as a retry or a restart can leave it). */
	async function parkAlso(
		d: ReturnType<typeof deviceWith>,
		id: string,
		op: MovementOp,
		reason = "budget_month_closed",
	) {
		await d.outbox.enqueue({
			clientId: id,
			entity: "budget",
			kind: op.kind,
			targetId: TARGET,
			baseVersion: null,
			payload: { ...op.body, title: "Dining", currency: "ARS" },
			device: { bookedAt: 1, changes: [], changed: [], base: null },
		} as never);
		await d.outbox.markConflict(id, reason);
	}
	const one = (op: MovementOp, old: string): Rebooking => ({
		op,
		title: "Dining",
		old,
	});

	it("books as if the parked entry were not there, and the two change places: the new one is sent, the old one is gone", async () => {
		const { s, d } = await parkedMove();
		d.writes.bookMovement.mockResolvedValueOnce(booked(M2));
		const out = await replaceMovementsOnDevice(d.device, [one(move(M2), M1)]);
		// The parked entry would answer blocked: the booking leaves it out.
		expect(d.writes.bookMovement).toHaveBeenLastCalledWith(move(M2), {
			budgetMoves: true,
			replacing: [M1],
		});
		expect(out).toMatchObject([{ settled: "synced", clientId: M2 }]);
		expect(await d.outbox.all()).toEqual([]);
		const acked = await d.outbox.acked();
		expect(acked.map((e) => e.clientId)).toEqual([M2]);
		// The tag that says which entry it replaced stays on the phone.
		expect(acked[0]?.payload).toMatchObject({ replaces: M1 });
		expect(s.budget.move).toHaveBeenCalledTimes(2);
		expect((s.budget.move.mock.calls[1] as unknown[])[0]).toEqual(
			move(M2).body,
		);
	});

	it("every parked month-closed movement is replaced in one run, in queue order, each booked with the whole set left out", async () => {
		const { s, d } = await parkedMove();
		await parkAlso(d, M2, move(M2));
		const M3 = "a3000000-0000-4000-8000-000000000003";
		const M4 = "a3000000-0000-4000-8000-000000000004";
		d.writes.bookMovement
			.mockResolvedValueOnce(booked(M3))
			.mockResolvedValueOnce(booked(M4));
		const out = await replaceMovementsOnDevice(d.device, [
			one(move(M3), M1),
			one(move(M4), M2),
		]);
		// Each is booked with every entry still parked for its month left out (the first one's is gone by the second).
		const [first, second] = d.writes.bookMovement.mock.calls.slice(-2);
		expect(first?.[1]).toEqual({ budgetMoves: true, replacing: [M1, M2] });
		expect(second?.[1]).toEqual({ budgetMoves: true, replacing: [M2] });
		expect(out.map((o) => [o.settled, "clientId" in o && o.clientId])).toEqual([
			["synced", M3],
			["synced", M4],
		]);
		expect(await d.outbox.all()).toEqual([]);
		// Sent in the order they were queued.
		expect(
			s.budget.move.mock.calls
				.slice(-2)
				.map((c) => (c[0] as { id: string }).id),
		).toEqual([M3, M4]);
	});

	it("the new entry is in the outbox before the old one leaves: a stop in between leaves both, never neither", async () => {
		const { d } = await parkedMove();
		d.writes.bookMovement.mockResolvedValueOnce(booked(M2));
		const discard = d.outbox.discard.bind(d.outbox);
		const seen: string[][] = [];
		jest.spyOn(d.outbox, "discard").mockImplementation(async (id) => {
			seen.push((await d.outbox.all()).map((e) => e.clientId));
			return discard(id);
		});
		await replaceMovementsOnDevice(d.device, [one(move(M2), M1)]);
		expect(seen[0]).toEqual([M1, M2]);
	});

	it("a stop between the new entry and the old one's discard: the old one is discarded, not booked again", async () => {
		const { d } = await parkedMove();
		d.writes.bookMovement.mockResolvedValueOnce(booked(M2));
		// The phone stops after the new entry is queued: the discard never runs.
		jest.spyOn(d.outbox, "discard").mockRejectedValueOnce(new Error("stop"));
		await expect(
			replaceMovementsOnDevice(d.device, [one(move(M2), M1)]),
		).rejects.toThrow("stop");
		expect((await d.outbox.all()).map((e) => e.clientId).sort()).toEqual(
			[M1, M2].sort(),
		);
		expect(await finishReplacements(d.device)).toBe(1);
		expect((await d.outbox.all()).map((e) => e.clientId)).toEqual([M2]);
		// Nothing is left to finish.
		expect(await finishReplacements(d.device)).toBe(0);
	});

	it("an entry that is not parked for its month is not replaced: blocked, nothing queued, nothing asked of the engine", async () => {
		const s = server();
		const d = deviceWith(s.api);
		s.budget.move.mockRejectedValue(new Error("Network request failed"));
		d.writes.bookMovement.mockResolvedValueOnce(booked(M1));
		await queueMovementOnDevice(d.device, move(), "Dining");
		d.writes.bookMovement.mockClear();
		expect(
			await replaceMovementsOnDevice(d.device, [one(move(M2), M1)]),
		).toEqual([{ settled: "blocked" }]);
		// Gone altogether: the same.
		expect(
			await replaceMovementsOnDevice(d.device, [one(move(M2), "nope")]),
		).toEqual([{ settled: "blocked" }]);
		expect(d.writes.bookMovement).not.toHaveBeenCalled();
		expect((await d.outbox.all()).map((e) => e.clientId)).toEqual([M1]);
	});

	it("a movement parked for another reason (a cap) is not replaced either, and the run stops there", async () => {
		const { d } = await parkedMove();
		await parkAlso(d, M2, move(M2), "budget_over_cap");
		d.writes.bookMovement.mockClear();
		expect(
			await replaceMovementsOnDevice(d.device, [one(move(M2), M2)]),
		).toEqual([{ settled: "blocked" }]);
		const M3 = "a3000000-0000-4000-8000-000000000003";
		d.writes.bookMovement.mockResolvedValueOnce(booked(M3));
		const out = await replaceMovementsOnDevice(d.device, [
			one(move(M3), M1),
			one(move("a3000000-0000-4000-8000-000000000005"), M2),
		]);
		// Only the entry still parked for its month is left out of the first booking: the cap-parked sibling keeps blocking.
		expect(d.writes.bookMovement.mock.calls.at(-1)?.[1]).toEqual({
			budgetMoves: true,
			replacing: [M1],
		});
		// The first is replaced and waits behind the cap-parked one, which is not replaced and stays.
		expect(out.map((o) => o.settled)).toEqual(["queued", "blocked"]);
		expect((await d.outbox.all()).map((e) => e.clientId)).toEqual([M2, M3]);
	});

	it("a movement the device then refuses leaves the parked entry where it was", async () => {
		const { d } = await parkedMove();
		d.writes.bookMovement.mockResolvedValueOnce({
			kind: "refused",
			reason: "budget_over_cap",
			code: "OVER_CAP",
			message: "x",
			availableMinor: 1,
		} as MovementAnswer);
		expect(
			await replaceMovementsOnDevice(d.device, [one(move(M2), M1)]),
		).toMatchObject([{ settled: "refused" }]);
		expect((await d.outbox.all()).map((e) => e.clientId)).toEqual([M1]);
	});

	it("keeps the book's currency beside the body for the Sync issues row, and never sends it", async () => {
		const s = server();
		const d = deviceWith(s.api);
		d.writes.bookMovement.mockResolvedValueOnce(booked(M1));
		await queueMovementOnDevice(d.device, move(), "Dining");
		expect((await d.outbox.acked())[0]?.payload).toMatchObject({
			title: "Dining",
			currency: "ARS",
		});
		expect(s.budget.move.mock.calls[0]?.[0]).toEqual(move().body);
	});
});

describe("rules written in two places", () => {
	it("the phone's list of writes that leave the budget alone is the engine's", () => {
		expect([...LEAVES_BUDGET_ALONE].sort()).toEqual(
			[...ENGINE_LEAVES_BUDGET_ALONE].sort(),
		);
	});

	it("an entry's client id is the engine's movement target, for each kind", () => {
		for (const op of [assign(), move(), cover()])
			expect(budgetClientIdOf(op as never)).toBe(movementTargetOf(op));
	});
});
