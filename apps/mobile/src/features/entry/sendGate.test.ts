import type { RetrospendClient } from "@retrospend/api-client";
import { createOutbox, type Outbox } from "@/data/outbox";
import { PARKED_CATEGORY } from "@/data/outbox-chain";
import { createMemoryStore } from "@/data/store";
import { parkedFrom } from "./parked-entry";
import { flushEntries, requeueEntry, undoSaved } from "./queue";
import {
	apiTransport,
	forgetUndoTokens,
	PARKED_SERVER_OFF,
	SEND_TIMEOUT_MS,
} from "./send";

// The sender asks the server again before it sends a category or a Wealth
// entry. A flag that is gone (the server rolled back below the contract the
// entry needs) parks the entry with a reason and sends nothing; one that
// cannot be read is a retry, never a guess and never the cache; an entry
// that needs no flag never asks. Try again sends once the flag is back.

const GIFTS = "6f1d1c1e-5b0e-4f5c-9c33-0a4a1c0f8a11";
const EXPENSE = "7a1d1c1e-5b0e-4f5c-9c33-0a4a1c0f8a22";
const ACCOUNT = "8b1d1c1e-5b0e-4f5c-9c33-0a4a1c0f8a33";
const network = () => new Error("Network request failed");

type Features = Record<string, boolean | undefined>;

/** A server whose features can change between flushes, and that records each call in order. */
function server(initial: Features | "down" = {}) {
	const state: { features: Features | "down" } = { features: initial };
	const calls: string[] = [];
	const serverInfo = jest.fn(async (..._args: unknown[]) => {
		if (state.features === "down") throw network();
		return { features: state.features };
	});
	const api = {
		platform: { serverInfo },
		categories: {
			create: jest.fn(async () => {
				calls.push("category");
				return { undo: "t-cat", version: 0 };
			}),
		},
		expenses: {
			create: jest.fn(async () => {
				calls.push("expense");
				return { undo: "t-exp", expense: { updatedAt: "v1" } };
			}),
		},
		transfers: {
			create: jest.fn(async () => {
				calls.push("transfer");
				return { undo: "t-tr" };
			}),
			delete: jest.fn(async () => {
				calls.push("transferDelete");
				return { undo: "t-trd" };
			}),
		},
		accounts: {
			create: jest.fn(async () => {
				calls.push("account");
				return { undo: "t-acc", result: { version: 0 } };
			}),
		},
		budget: {
			move: jest.fn(async () => {
				calls.push("move");
				return { result: {}, undo: "t-move" };
			}),
		},
	};
	return {
		api,
		calls,
		serverInfo,
		set: (features: Features | "down") => {
			state.features = features;
		},
		client: api as never as RetrospendClient,
	};
}

const open = () => createOutbox(createMemoryStore(), "scope");

const queueCategory = (outbox: Outbox) =>
	outbox.enqueue({
		clientId: GIFTS,
		entity: "categories",
		kind: "create",
		targetId: GIFTS,
		baseVersion: null,
		payload: { id: GIFTS, name: "Gifts", color: "pink" },
	});
const queueExpenseIn = (outbox: Outbox) =>
	outbox.enqueue({
		clientId: EXPENSE,
		entity: "expenses",
		kind: "create",
		targetId: EXPENSE,
		baseVersion: null,
		chainOn: [GIFTS],
		payload: { id: EXPENSE, categoryId: GIFTS, title: "Book" },
	});
const queueAccount = (outbox: Outbox) =>
	outbox.enqueue({
		clientId: ACCOUNT,
		entity: "accounts",
		kind: "create",
		targetId: ACCOUNT,
		baseVersion: null,
		payload: { id: ACCOUNT, name: "Savings", title: "Savings" },
	});

const flush = (outbox: Outbox, s: ReturnType<typeof server>) =>
	flushEntries(outbox, s.client, apiTransport(s.client));

beforeEach(forgetUndoTokens);

describe("a category entry the server no longer takes", () => {
	it("is parked with a reason and nothing is sent, and what waits for it parks too", async () => {
		const s = server({ categoryWrites: false });
		const outbox = open();
		await queueCategory(outbox);
		await queueExpenseIn(outbox);
		expect(await flush(outbox, s)).toMatchObject({ sent: 0, conflicts: 1 });
		expect(s.calls).toEqual([]);
		const [category, expense] = await outbox.all();
		expect(category).toMatchObject({
			state: "conflict",
			lastError: PARKED_SERVER_OFF,
		});
		expect(expense).toMatchObject({
			state: "conflict",
			lastError: PARKED_CATEGORY,
		});
	});

	it("is sent by Try again once the flag is back, the category before its expense", async () => {
		const s = server({ categoryWrites: false });
		const outbox = open();
		await queueCategory(outbox);
		await queueExpenseIn(outbox);
		await flush(outbox, s);
		s.set({ categoryWrites: true });
		await requeueEntry(outbox, GIFTS);
		expect(await flush(outbox, s)).toMatchObject({ sent: 2, conflicts: 0 });
		expect(s.calls).toEqual(["category", "expense"]);
		expect(await outbox.all()).toEqual([]);
	});

	it("reads as a refused write that Try again may send, whatever its kind", async () => {
		const outbox = open();
		await queueCategory(outbox);
		await outbox.markConflict(GIFTS, PARKED_SERVER_OFF);
		const [parked] = await outbox.all();
		expect(parkedFrom(parked as never)).toMatchObject({
			reason: PARKED_SERVER_OFF,
			retryable: true,
		});
		// A whole-account edit is otherwise Discard only: it was never refused by the server.
		const edit = {
			...parked,
			entity: "accounts",
			kind: "update",
			lastError: PARKED_SERVER_OFF,
		};
		expect(parkedFrom(edit as never)).toMatchObject({ retryable: true });
	});
});

describe("the resend of an Undo", () => {
	it("asks too: a create whose answer was lost is not sent again to a server that no longer takes it", async () => {
		const s = server({ categoryWrites: false });
		const outbox = open();
		await queueCategory(outbox);
		await outbox.markSending(GIFTS);
		await outbox.markFailed(GIFTS, "offline");
		expect(
			await undoSaved({
				outbox,
				api: s.client,
				transport: apiTransport(s.client),
				clientId: GIFTS,
			}),
		).toBe("failed");
		expect(s.calls).toEqual([]);
		expect((await outbox.all())[0]).toMatchObject({
			state: "conflict",
			lastError: PARKED_SERVER_OFF,
		});
	});
});

describe("a Wealth entry the server no longer takes", () => {
	it("is parked with a reason and nothing is sent, and sent by Try again once wealthWrites is back", async () => {
		// categoryWrites on is not its word.
		const s = server({ categoryWrites: true, wealthWrites: false });
		const outbox = open();
		await queueAccount(outbox);
		expect(await flush(outbox, s)).toMatchObject({ sent: 0, conflicts: 1 });
		expect(s.calls).toEqual([]);
		expect((await outbox.all())[0]).toMatchObject({
			state: "conflict",
			lastError: PARKED_SERVER_OFF,
		});
		s.set({ wealthWrites: true });
		await requeueEntry(outbox, ACCOUNT);
		expect(await flush(outbox, s)).toMatchObject({ sent: 1, conflicts: 0 });
		expect(s.calls).toEqual(["account"]);
	});
});

describe("a budget movement the server no longer takes", () => {
	const MOVE = "ab1d1c1e-5b0e-4f5c-9c33-0a4a1c0f8a55";
	const queueMove = (outbox: Outbox) =>
		outbox.enqueue({
			clientId: MOVE,
			entity: "budget",
			kind: "move",
			targetId: "budget:book",
			baseVersion: null,
			payload: { id: MOVE, month: 202611, amount: "1.00", kind: "MOVE" },
		});

	it("is parked with a reason and nothing is sent, and sent by Try again once budgetMoves is back", async () => {
		// The other flags on are not its word.
		const s = server({
			categoryWrites: true,
			wealthWrites: true,
			budgetMoves: false,
		});
		const outbox = open();
		await queueMove(outbox);
		expect(await flush(outbox, s)).toMatchObject({ sent: 0, conflicts: 1 });
		expect(s.calls).toEqual([]);
		const [parked] = await outbox.all();
		expect(parked).toMatchObject({
			state: "conflict",
			lastError: PARKED_SERVER_OFF,
		});
		expect(parkedFrom(parked as never)).toMatchObject({ retryable: true });
		s.set({ budgetMoves: true });
		await requeueEntry(outbox, MOVE);
		expect(await flush(outbox, s)).toMatchObject({ sent: 1, conflicts: 0 });
		expect(s.calls).toEqual(["move"]);
	});

	it("a server that cannot be read holds it back for later, never sent", async () => {
		const s = server("down");
		const outbox = open();
		await queueMove(outbox);
		expect(await flush(outbox, s)).toMatchObject({ sent: 0, stopped: true });
		expect(s.calls).toEqual([]);
		expect((await outbox.all())[0]?.state).toBe("failed");
	});
});

describe("a transfer", () => {
	const TRANSFER = "9c1d1c1e-5b0e-4f5c-9c33-0a4a1c0f8a44";
	const queueTransfer = (outbox: Outbox, booked: boolean) =>
		outbox.enqueue({
			clientId: TRANSFER,
			entity: "transfers",
			kind: "create",
			targetId: TRANSFER,
			baseVersion: null,
			payload: { id: TRANSFER, fromAccountId: "a", toAccountId: "b" },
			...(booked ? { device: { bookedAt: 1, changes: [], changed: [] } } : {}),
		});

	it("created by a Wealth write (booked on the phone, with client leg ids) is parked when wealthWrites is gone, and sent once it is back", async () => {
		const s = server({ wealthWrites: false });
		const outbox = open();
		await queueTransfer(outbox, true);
		expect(await flush(outbox, s)).toMatchObject({ sent: 0, conflicts: 1 });
		expect(s.calls).toEqual([]);
		expect((await outbox.all())[0]).toMatchObject({
			state: "conflict",
			lastError: PARKED_SERVER_OFF,
		});
		s.set({ wealthWrites: true });
		await requeueEntry(outbox, TRANSFER);
		expect(await flush(outbox, s)).toMatchObject({ sent: 1 });
		expect(s.calls).toEqual(["transfer"]);
	});

	it("created by the composer (never booked) needs no flag and never asks", async () => {
		const s = server("down");
		const outbox = open();
		await queueTransfer(outbox, false);
		expect(await flush(outbox, s)).toMatchObject({ sent: 1 });
		expect(s.serverInfo).not.toHaveBeenCalled();
	});

	it("deleted is a Wealth write: parked when wealthWrites is gone", async () => {
		const s = server({ wealthWrites: false });
		const outbox = open();
		await outbox.enqueue({
			clientId: TRANSFER,
			entity: "transfers",
			kind: "delete",
			targetId: "t1",
			baseVersion: null,
			payload: { id: "t1" },
		});
		expect(await flush(outbox, s)).toMatchObject({ sent: 0, conflicts: 1 });
		expect(s.calls).toEqual([]);
	});
});

describe("a server that cannot be read", () => {
	it("holds the entry back for later: not sent, not parked, and the last answer in the cache is not used", async () => {
		const s = server("down");
		const outbox = open();
		await queueCategory(outbox);
		expect(await flush(outbox, s)).toMatchObject({ sent: 0, stopped: true });
		expect(s.calls).toEqual([]);
		expect((await outbox.all())[0]).toMatchObject({ state: "failed" });
		s.set({ categoryWrites: true });
		expect(await flush(outbox, s)).toMatchObject({ sent: 1 });
		expect(s.calls).toEqual(["category"]);
	});

	it("an answer with no features is as unreadable as no answer", async () => {
		const s = server();
		s.serverInfo.mockResolvedValue({} as never);
		const outbox = open();
		await queueAccount(outbox);
		expect(await flush(outbox, s)).toMatchObject({ sent: 0, stopped: true });
		expect(s.calls).toEqual([]);
		expect((await outbox.all())[0]?.state).toBe("failed");
	});

	it("gives up waiting on a server that never answers, as a send does", async () => {
		jest.useFakeTimers();
		try {
			const s = server();
			s.serverInfo.mockImplementation(
				(...args: unknown[]) =>
					new Promise((_, reject) => {
						(
							args[1] as { signal?: AbortSignal } | undefined
						)?.signal?.addEventListener("abort", () => reject(network()));
					}) as never,
			);
			const outbox = open();
			await queueCategory(outbox);
			const run = flush(outbox, s);
			await jest.advanceTimersByTimeAsync(SEND_TIMEOUT_MS + 1);
			expect(await run).toMatchObject({ sent: 0, stopped: true });
			expect(s.calls).toEqual([]);
		} finally {
			jest.useRealTimers();
		}
	});
});

describe("what the gate leaves alone", () => {
	it("an expense with no category entry never asks the server, whatever it says", async () => {
		const s = server("down");
		const outbox = open();
		await outbox.enqueue({
			clientId: EXPENSE,
			entity: "expenses",
			kind: "create",
			targetId: EXPENSE,
			baseVersion: null,
			payload: { id: EXPENSE, title: "Book" },
		});
		expect(await flush(outbox, s)).toMatchObject({ sent: 1 });
		expect(s.serverInfo).not.toHaveBeenCalled();
	});

	it("asks once for the whole flush, however many entries need it", async () => {
		const s = server({ categoryWrites: true, wealthWrites: true });
		const outbox = open();
		await queueCategory(outbox);
		await queueAccount(outbox);
		expect(await flush(outbox, s)).toMatchObject({ sent: 2 });
		expect(s.serverInfo).toHaveBeenCalledTimes(1);
	});
});
