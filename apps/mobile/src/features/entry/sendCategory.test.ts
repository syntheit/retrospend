import type { RetrospendClient } from "@retrospend/api-client";
import { CATEGORY_EDIT_FIELDS } from "@retrospend/api-contract/categories";
import {
	apiTransport,
	createEntrySender,
	forgetUndoTokens,
	PARKED_CATEGORY_CHANGED,
	PARKED_ID_TAKEN,
	PARKED_NAME_TAKEN,
	PARKED_NO_STAMP,
	undoFor,
	undoWith,
} from "./send";

// The plain sender for a category create and edit: the id it writes under, the
// version it checks against, the fields it names (a name only for a rename,
// never a kind), what it adopts from the answer, and the answers that park it.

const ID = "6f1d1c1e-5b0e-4f5c-9c33-0a4a1c0f8a11";
const KEY = "11111111-1111-4111-8111-111111111111";

const entry = (over: Record<string, unknown> = {}) =>
	({
		clientId: KEY,
		entity: "categories",
		kind: "update",
		targetId: ID,
		baseVersion: "4",
		payload: { id: ID, excludeByDefault: true },
		state: "pending",
		attempts: 1,
		networkFailures: 0,
		serverErrors: 0,
		lastError: null,
		createdAt: "",
		...over,
	}) as never;

const problem = (status: number, code: string) =>
	Object.assign(new Error(code), { status, code });

const clientOf = (api: Record<string, unknown>) =>
	api as never as RetrospendClient;
const send = (api: Record<string, unknown>, e: unknown) =>
	createEntrySender(apiTransport(clientOf(api)))(e as never);

const options = expect.objectContaining({ context: { idempotencyKey: KEY } });

beforeEach(forgetUndoTokens);

describe("sending a category create", () => {
	it("writes under the entry's target id with the fields it holds, and adopts the answered version", async () => {
		const create = jest.fn(async () => ({ undo: "tok", version: 0 }));
		const sent = await send(
			{ categories: { create } },
			entry({
				kind: "create",
				baseVersion: null,
				payload: {
					id: "ignored",
					name: "Gifts",
					color: "pink",
					kind: "income",
					excludeByDefault: true,
					title: "kept for Sync issues",
				},
			}),
		);
		expect(create).toHaveBeenCalledWith(
			{
				id: ID,
				name: "Gifts",
				color: "pink",
				kind: "income",
				excludeByDefault: true,
			},
			options,
		);
		// The version the answer named, as text: the device never counts the server's.
		expect(sent).toEqual({ status: "sent", version: "0" });
		expect(undoFor(KEY)).toMatchObject({
			entity: "categories",
			token: "tok",
			target: ID,
			kind: "create",
		});
	});

	it("a taken id parks with its code and is never counted as sent", async () => {
		const create = jest.fn(async () => {
			throw problem(409, "id_taken");
		});
		const sent = await send(
			{ categories: { create } },
			entry({ kind: "create", baseVersion: null }),
		);
		expect(sent).toEqual({
			status: "conflict",
			reason: PARKED_ID_TAKEN,
			http: 409,
		});
	});

	it("a name another category holds parks as a plain conflict", async () => {
		const create = jest.fn(async () => {
			throw problem(409, "conflict");
		});
		expect(
			await send(
				{ categories: { create } },
				entry({ kind: "create", baseVersion: null }),
			),
		).toEqual({ status: "conflict", reason: PARKED_NAME_TAKEN, http: 409 });
	});

	it("waits for the network, never parked", async () => {
		const create = jest.fn(async () => {
			throw new Error("Network request failed");
		});
		expect(
			await send(
				{ categories: { create } },
				entry({ kind: "create", baseVersion: null }),
			),
		).toMatchObject({ status: "retry", kind: "network" });
	});
});

describe("sending a category edit", () => {
	it("names the version the entry was based on and only the fields it holds: a toggle sends no name", async () => {
		const update = jest.fn(async (_body: Record<string, unknown>) => ({
			undo: "tok",
			version: 5,
		}));
		const sent = await send({ categories: { update } }, entry());
		expect(update).toHaveBeenCalledWith(
			{ id: ID, excludeByDefault: true, expectedVersion: 4 },
			options,
		);
		expect(update.mock.calls[0]?.[0]).not.toHaveProperty("name");
		expect(sent).toEqual({ status: "sent", version: "5" });
		expect(undoFor(KEY)).toMatchObject({
			entity: "categories",
			target: ID,
			kind: "update",
		});
	});

	it("sends a name when the edit is a rename, and never a kind", async () => {
		const update = jest.fn(async (_body: Record<string, unknown>) => ({
			undo: "tok",
			version: 6,
		}));
		await send(
			{ categories: { update } },
			entry({
				payload: { id: ID, name: "Meals", color: "red", kind: "income" },
			}),
		);
		expect(update).toHaveBeenCalledWith(
			{ id: ID, name: "Meals", color: "red", expectedVersion: 4 },
			options,
		);
		expect(update.mock.calls[0]?.[0]).not.toHaveProperty("kind");
	});

	it("sends every field the contract lets an edit name, and nothing it does not", async () => {
		const update = jest.fn(async (_body: Record<string, unknown>) => ({
			undo: "tok",
			version: 6,
		}));
		const everything = Object.fromEntries(
			CATEGORY_EDIT_FIELDS.map((f) => [
				f,
				f === "excludeByDefault" ? true : "x",
			]),
		);
		await send(
			{ categories: { update } },
			entry({ payload: { id: ID, ...everything, kind: "income", junk: 1 } }),
		);
		expect(update.mock.calls[0]?.[0]).toEqual({
			id: ID,
			...everything,
			expectedVersion: 4,
		});
	});

	it("a clear of the icon is sent as a null, not left out", async () => {
		const update = jest.fn(async (_body: Record<string, unknown>) => ({
			undo: "tok",
			version: 6,
		}));
		await send(
			{ categories: { update } },
			entry({ payload: { id: ID, icon: null } }),
		);
		expect(update).toHaveBeenCalledWith(
			{ id: ID, icon: null, expectedVersion: 4 },
			options,
		);
	});

	it("never goes out with no version: an edit with a chain that resolved to nothing is parked no_stamp", async () => {
		const update = jest.fn();
		expect(
			await send(
				{ categories: { update } },
				entry({ baseVersion: { after: "x" } }),
			),
		).toEqual({ status: "conflict", reason: PARKED_NO_STAMP });
		expect(update).not.toHaveBeenCalled();
	});

	it("a moved category parks as category_changed", async () => {
		const update = jest.fn(async () => {
			throw problem(409, "category_changed");
		});
		expect(await send({ categories: { update } }, entry())).toEqual({
			status: "conflict",
			reason: PARKED_CATEGORY_CHANGED,
			http: 409,
		});
	});
});

describe("taking a category write back through the server", () => {
	it("goes to the category undo route, under the undo key", async () => {
		const undo = jest.fn(async () => ({ id: ID, redo: "r" }));
		await undoWith(
			apiTransport(clientOf({ categories: { undo } })),
			{ entity: "categories", token: "tok", target: ID, kind: "create" },
			KEY,
		);
		expect(undo).toHaveBeenCalledWith(
			{ token: "tok" },
			expect.objectContaining({ context: { idempotencyKey: `${KEY}-undo` } }),
		);
	});
});

describe("a category entry is one the sender knows", () => {
	it("a kind it does not send (a delete) is held, not sent", async () => {
		expect(
			await send({}, entry({ kind: "delete", baseVersion: null })),
		).toMatchObject({ status: "retry" });
	});
});
