import { BUDGET_REASONS } from "@retrospend/api-contract/errors";
import { describe, expect, it, vi } from "vitest";
import { undoInputSchema } from "../../api-contract/src/budget/inputs";
import {
	type BudgetRefusal,
	budgetBodyOf,
	budgetRefusalOf,
	budgetTargetOf,
	dispatchBudget,
	undoBudgetMovement,
	undoIdOf,
} from "./budget-wire";
import { createRetrospendClient, type RetrospendClient } from "./index";

const ID = "0b1f6d6e-3c1a-4f1e-9a57-5c1f4d3a2b10";
const MOVE = {
	id: ID,
	month: 202611,
	from: ID,
	to: ID,
	amount: "10.00",
	kind: "MOVE" as const,
};

/** A refused move through the real client, answered with this problem body. */
async function refused(status: number, body: Record<string, unknown>) {
	const client = createRetrospendClient({
		baseUrl: "https://example.test",
		fetch: (async () =>
			new Response(JSON.stringify({ status, ...body }), {
				status,
				headers: { "content-type": "application/problem+json" },
			})) as unknown as typeof fetch,
	});
	return client.budget.move(MOVE).then(
		() => null,
		(e: unknown) => budgetRefusalOf(e),
	);
}

describe("budgetRefusalOf", () => {
	it("reads the stable reason and, on a cap, what the envelope holds", async () => {
		expect(
			await refused(400, {
				code: "bad_request",
				reason: "budget_over_cap",
				availableMinor: 2_910_000,
				detail: "that is more than the envelope holds",
			}),
		).toEqual({ reason: "budget_over_cap", availableMinor: 2_910_000 });
	});

	it("reads every budget reason, each as itself, whatever the code", async () => {
		for (const reason of BUDGET_REASONS) {
			const got = await refused(409, { code: "conflict", reason });
			expect(got?.reason, reason).toBe(reason);
		}
	});

	it("is null for a refusal with no budget reason, and for a server that sends code alone", async () => {
		expect(await refused(400, { code: "bad_request" })).toBeNull();
		expect(await refused(409, { code: "conflict" })).toBeNull();
		expect(await refused(409, { code: "category_changed" })).toBeNull();
		expect(
			await refused(400, { code: "bad_request", reason: "budget_made_up" }),
		).toBeNull();
		expect(budgetRefusalOf(new Error("offline"))).toBeNull();
		expect(budgetRefusalOf(undefined)).toBeNull();
	});

	it("keeps availableMinor to a cap, and to an integer", async () => {
		expect(
			await refused(400, {
				code: "bad_request",
				reason: "budget_month_closed",
				availableMinor: 5,
			}),
		).toEqual({ reason: "budget_month_closed" });
		expect(
			await refused(400, {
				code: "bad_request",
				reason: "budget_over_cap",
				availableMinor: 1.5,
			}),
		).toEqual({ reason: "budget_over_cap" });
		expect(
			await refused(400, { code: "bad_request", reason: "budget_over_cap" }),
		).toEqual({ reason: "budget_over_cap" });
	});

	it("types a cap with its amount, so a sender can branch on the reason", async () => {
		const r = (await refused(400, {
			code: "bad_request",
			reason: "budget_over_cap",
			availableMinor: 7,
		})) as BudgetRefusal;
		const held = r.reason === "budget_over_cap" ? r.availableMinor : undefined;
		expect(held).toBe(7);
	});
});

const OPTIONS = {
	context: { idempotencyKey: "k" },
	signal: new AbortController().signal,
};
const ITEM = { id: ID, envelopeId: ID, amount: "100000.00" };

function fakeApi() {
	const done = (undo: string | null) =>
		vi.fn(async () => ({ result: {}, undo }));
	const budget = {
		assign: done("t-assign"),
		move: done(null),
		cover: done("t-cover"),
		undoMovement: vi.fn(async () => ({ result: {}, undo: null })),
	};
	return { budget, api: { budget } as unknown as RetrospendClient };
}

describe("dispatchBudget", () => {
	it("writes an assign, a move and a cover under the entry's client id, whatever the payload's id, and never sends the title", async () => {
		const { budget, api } = fakeApi();
		const CLIENT = "7a1d1c1e-5b0e-4f5c-9c33-0a4a1c0f8a22";
		const sent = await dispatchBudget(
			api,
			{
				clientId: CLIENT,
				entity: "budget",
				kind: "assign",
				payload: {
					batchId: ID,
					month: 202611,
					mode: "add",
					items: [ITEM],
					title: "Dining",
				},
			},
			OPTIONS,
		);
		expect(budget.assign).toHaveBeenCalledWith(
			{ batchId: CLIENT, month: 202611, mode: "add", items: [ITEM] },
			OPTIONS,
		);
		expect(sent).toEqual({ undo: "t-assign" });
		// A move answered with no token: "".
		expect(
			await dispatchBudget(
				api,
				{ clientId: CLIENT, entity: "budget", kind: "move", payload: MOVE },
				OPTIONS,
			),
		).toEqual({ undo: "" });
		expect(budget.move).toHaveBeenCalledWith({ ...MOVE, id: CLIENT }, OPTIONS);
		await dispatchBudget(
			api,
			{
				clientId: CLIENT,
				entity: "budget",
				kind: "cover",
				payload: {
					id: ID,
					month: 202611,
					envelopeId: ID,
					from: null,
					amount: "1.00",
				},
			},
			OPTIONS,
		);
		expect(budget.cover.mock.calls[0]?.[0]).toMatchObject({ id: CLIENT });
	});

	it("sends nothing for a batch, a payload that is no body or a kind it does not know", async () => {
		const { budget, api } = fakeApi();
		const entry = (kind: string, payload: unknown) => ({
			clientId: ID,
			entity: "budget",
			kind,
			payload,
		});
		const batch = {
			batchId: ID,
			month: 202611,
			mode: "add",
			items: [ITEM, ITEM],
		};
		await expect(
			dispatchBudget(api, entry("assign", batch), OPTIONS),
		).rejects.toThrow();
		await expect(
			dispatchBudget(api, entry("assign", { ...batch, items: [] }), OPTIONS),
		).rejects.toThrow();
		await expect(
			dispatchBudget(api, entry("move", null), OPTIONS),
		).rejects.toThrow();
		await expect(
			dispatchBudget(api, entry("move", [MOVE]), OPTIONS),
		).rejects.toThrow();
		await expect(
			dispatchBudget(api, entry("undo", MOVE), OPTIONS),
		).rejects.toThrow();
		for (const call of Object.values(budget))
			expect(call).not.toHaveBeenCalled();
		expect(budgetBodyOf(entry("assign", batch))).toBeNull();
		expect(budgetBodyOf(entry("move", { ...MOVE, title: "x" }))).toEqual(MOVE);
		// The book's currency is kept for the Sync issues row and never sent either.
		expect(
			budgetBodyOf(
				entry("move", { ...MOVE, title: "x", currency: "ARS", replaces: ID }),
			),
		).toEqual(MOVE);
	});
});

describe("undoBudgetMovement", () => {
	const target = { movementId: ID };

	it("undoes a movement by its id, and an assign by its batch", async () => {
		const { budget, api } = fakeApi();
		await undoBudgetMovement(api, { id: ID, target }, OPTIONS);
		expect(budget.undoMovement).toHaveBeenCalledWith(
			{ id: ID, target },
			OPTIONS,
		);
		expect(budgetTargetOf({ kind: "move", clientId: "m" })).toEqual({
			movementId: "m",
		});
		expect(budgetTargetOf({ kind: "cover", clientId: "c" })).toEqual({
			movementId: "c",
		});
		expect(budgetTargetOf({ kind: "assign", clientId: "b" })).toEqual({
			batchId: "b",
		});
	});

	it("takes another undo of the same movement as done, and any other refusal as a failure", async () => {
		const client = (status: number, reason: string) =>
			createRetrospendClient({
				baseUrl: "https://example.test",
				fetch: (async () =>
					new Response(
						JSON.stringify({
							status,
							code: status === 400 ? "bad_request" : "conflict",
							reason,
						}),
						{
							status,
							headers: { "content-type": "application/problem+json" },
						},
					)) as unknown as typeof fetch,
			});
		await expect(
			undoBudgetMovement(
				client(409, "budget_already_undone"),
				{ id: ID, target },
				OPTIONS,
			),
		).resolves.toBeUndefined();
		await expect(
			undoBudgetMovement(
				client(400, "budget_month_closed"),
				{ id: ID, target },
				OPTIONS,
			),
		).rejects.toMatchObject({ status: 400 });
		await expect(
			undoBudgetMovement(
				client(409, "budget_id_reused"),
				{ id: ID, target },
				OPTIONS,
			),
		).rejects.toMatchObject({ status: 409 });
	});
});

describe("undoIdOf", () => {
	it("is a uuid the route takes, the same for the same key and another for another", () => {
		const a = undoIdOf(`${ID}-undo`);
		expect(a).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
		);
		expect(undoIdOf(`${ID}-undo`)).toBe(a);
		const ids = new Set(
			[`${ID}-undo`, `${ID}-undo-1`, `${ID}-undo-2`, "other-undo-1"].map(
				undoIdOf,
			),
		);
		expect(ids.size).toBe(4);
		expect(
			undoInputSchema.safeParse({ id: a, target: { movementId: ID } }).success,
		).toBe(true);
	});
});
