/**
 * The phone's wire for a queued budget movement (@retrospend/api-client
 * budget-wire.ts) over the real v1 routes: an assign, a move and a cover are
 * written under the entry's own ids (the batch id of an assign, the id of a
 * move or cover), a resend under the same key and ids writes nothing more, a
 * refusal arrives with the stable reason the sender parks on (and what the
 * envelope holds on a cap), and a sent movement is taken back by its id or its
 * batch, with an id of its own for every undo.
 *
 * Hand-derived, ARS home, blue 1 USD = 1,545 ARS, the world of
 * movement-characterization-fixture.ts (amounts in ARS minor units): To assign
 * 100_000_000, Dining spent 7_090_000 so its Left is -7_090_000.
 *   assign +10_000_000 to Dining: To assign 90_000_000, Dining 2_910_000
 *   move 1_000_000 Dining to Rent: Dining 1_910_000, Rent 1_000_000, pool kept
 *   cover Dining from To assign 7_090_000: Dining 0, To assign 92_910_000
 */
import { randomUUID } from "node:crypto";
import type { RetrospendClient } from "@retrospend/api-client";
import {
	budgetRefusalOf,
	budgetTargetOf,
	dispatchBudget,
	undoBudgetMovement,
} from "@retrospend/api-client/budget-wire";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
	arsWorld,
	figures,
	installRates,
	ledger,
	THIS,
	uuid,
	type World,
} from "~/server/api/v1/budget/__tests__/movement-characterization-fixture";
import { rotatingClient } from "~/test/parity/pull";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

beforeAll(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	await installRates();
});
afterAll(() => {
	vi.useRealTimers();
});

const LAST = 202610;
const optionsFor = (key: string) =>
	({
		context: { idempotencyKey: key },
		signal: new AbortController().signal,
	}) as never;

type Sent = "assign" | "move" | "cover";
const entryOf = (
	kind: Sent,
	clientId: string,
	payload: Record<string, unknown>,
) => ({ clientId, entity: "budget", kind, payload });

async function world() {
	const w: World = await arsWorld();
	const api = rotatingClient(w.userId) as RetrospendClient;
	const id = (name: string) => w.ids[name] as string;
	const assign = (batchId = uuid(), itemId = uuid(), minor = "100000.00") =>
		entryOf("assign", batchId, {
			batchId,
			month: THIS,
			mode: "add",
			items: [{ id: itemId, envelopeId: id("Dining"), amount: minor }],
			title: "Dining",
		});
	const move = (movementId = uuid(), amount = "10000.00") =>
		entryOf("move", movementId, {
			id: movementId,
			month: THIS,
			from: id("Dining"),
			to: id("Rent"),
			amount,
			kind: "MOVE",
		});
	return { w, api, id, assign, move };
}

/** What a refused write raised: the status and code the sender sees, and the reason read from it. */
const refusedWith = (error: unknown) => ({
	status: (error as { status?: number }).status,
	code: (error as { code?: string }).code,
	refusal: budgetRefusalOf(error),
});

describe("a movement sent over the real routes", () => {
	it("an assign goes out under its batch id and item id, and the answer carries an undo token", async () => {
		const { w, api, assign } = await world();
		const batch = uuid();
		const item = uuid();
		const sent = await dispatchBudget(
			api,
			assign(batch, item),
			optionsFor(batch),
		);
		expect(sent.undo).not.toBe("");
		const rows = await ledger(w);
		expect(rows).toEqual([
			expect.objectContaining({
				id: item,
				kind: "ASSIGN",
				to: "Dining",
				minor: 10_000_000,
				batchId: batch,
			}),
		]);
		expect(await figures(w)).toMatchObject({
			notPlannedYet: 90_000_000,
			left: 2_910_000,
		});
	});

	it("a resend under the same key and ids writes nothing more (a lost answer is a replay)", async () => {
		const { w, api, assign } = await world();
		const batch = uuid();
		const entry = assign(batch);
		await dispatchBudget(api, entry, optionsFor(batch));
		await dispatchBudget(api, entry, optionsFor(batch));
		expect(await ledger(w)).toHaveLength(1);
		expect(await figures(w)).toMatchObject({ notPlannedYet: 90_000_000 });
	});

	it("a move goes out under its own id and moves money between envelopes, not out of To assign", async () => {
		const { w, api, assign, move } = await world();
		await dispatchBudget(api, assign(), optionsFor(uuid()));
		const id = uuid();
		await dispatchBudget(api, move(id), optionsFor(id));
		const row = (await ledger(w)).find((r) => r.id === id);
		expect(row).toMatchObject({
			kind: "MOVE",
			from: "Dining",
			to: "Rent",
			minor: 1_000_000,
		});
		expect(await figures(w, "Dining")).toMatchObject({
			notPlannedYet: 90_000_000,
			left: 1_910_000,
		});
		expect(await figures(w, "Rent")).toMatchObject({ left: 1_000_000 });
	});

	it("a cover goes out under its own id and takes the overspend from To assign", async () => {
		const { w, api, id } = await world();
		const cid = uuid();
		await dispatchBudget(
			api,
			entryOf("cover", cid, {
				id: cid,
				month: THIS,
				envelopeId: id("Dining"),
				from: null,
				amount: "70900.00",
			}),
			optionsFor(cid),
		);
		expect(await figures(w)).toMatchObject({
			notPlannedYet: 92_910_000,
			left: 0,
		});
		expect((await ledger(w)).find((r) => r.id === cid)).toMatchObject({
			kind: "COVER",
			minor: 7_090_000,
		});
	});
});

describe("a refused movement carries the reason the sender parks on, and writes nothing", () => {
	it("a cap: 400 bad_request, budget_over_cap, and what the envelope holds", async () => {
		const { w, api, assign, move } = await world();
		await dispatchBudget(api, assign(), optionsFor(uuid()));
		const id = uuid();
		const error = await dispatchBudget(
			api,
			move(id, "29100.01"),
			optionsFor(id),
		).catch((e: unknown) => e);
		expect(refusedWith(error)).toEqual({
			status: 400,
			code: "bad_request",
			refusal: { reason: "budget_over_cap", availableMinor: 2_910_000 },
		});
		expect((await ledger(w)).some((r) => r.id === id)).toBe(false);
		// Exactly what it holds goes.
		await dispatchBudget(api, move(uuid(), "29100.00"), optionsFor(uuid()));
		expect(await figures(w, "Dining")).toMatchObject({ left: 0 });
	});

	it("a closed month: 400 bad_request, budget_month_closed", async () => {
		const { w, api } = await world();
		const batch = uuid();
		const error = await dispatchBudget(
			api,
			entryOf("assign", batch, {
				batchId: batch,
				month: LAST,
				mode: "add",
				items: [
					{ id: uuid(), envelopeId: w.ids.Dining as string, amount: "1.00" },
				],
			}),
			optionsFor(batch),
		).catch((e: unknown) => e);
		expect(refusedWith(error)).toEqual({
			status: 400,
			code: "bad_request",
			refusal: { reason: "budget_month_closed" },
		});
		expect(await ledger(w)).toEqual([]);
	});

	it("an id held under other figures: 409 conflict, budget_id_reused, and the first rows stand", async () => {
		const { w, api, assign } = await world();
		const batch = uuid();
		const item = uuid();
		await dispatchBudget(
			api,
			assign(batch, item, "100000.00"),
			optionsFor(batch),
		);
		// The same ids under another amount, with a key of its own: not a replay.
		const error = await dispatchBudget(
			api,
			assign(batch, item, "5.00"),
			optionsFor(randomUUID()),
		).catch((e: unknown) => e);
		expect(refusedWith(error)).toEqual({
			status: 409,
			code: "conflict",
			refusal: { reason: "budget_id_reused" },
		});
		const rows = await ledger(w);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ id: item, minor: 10_000_000 });
	});
});

describe("a sent movement taken back by its id", () => {
	it("an assign is undone by its batch id, and the money is back", async () => {
		const { w, api, assign } = await world();
		const entry = assign();
		await dispatchBudget(api, entry, optionsFor(entry.clientId));
		await undoBudgetMovement(
			api,
			{ id: uuid(), target: budgetTargetOf(entry) },
			optionsFor("u1"),
		);
		expect(await figures(w)).toMatchObject({
			notPlannedYet: 100_000_000,
			left: -7_090_000,
		});
		expect(await ledger(w)).toHaveLength(2);
	});

	it("a move is undone by its movement id", async () => {
		const { w, api, assign, move } = await world();
		await dispatchBudget(api, assign(), optionsFor(uuid()));
		const entry = move();
		await dispatchBudget(api, entry, optionsFor(entry.clientId));
		await undoBudgetMovement(
			api,
			{ id: uuid(), target: budgetTargetOf(entry) },
			optionsFor("u2"),
		);
		expect(await figures(w, "Dining")).toMatchObject({ left: 2_910_000 });
		expect(await figures(w, "Rent")).toMatchObject({ left: 0 });
	});

	it("another undo of the same movement under a new id is read as done and writes nothing", async () => {
		const { w, api, assign } = await world();
		const entry = assign();
		await dispatchBudget(api, entry, optionsFor(entry.clientId));
		const target = budgetTargetOf(entry);
		await undoBudgetMovement(api, { id: uuid(), target }, optionsFor("u3"));
		await undoBudgetMovement(api, { id: uuid(), target }, optionsFor("u4"));
		expect(await ledger(w)).toHaveLength(2);
	});

	it("an undo of a month that has closed is refused and the movement stands", async () => {
		const { w, api, assign } = await world();
		const entry = assign();
		await dispatchBudget(api, entry, optionsFor(entry.clientId));
		// The month turns past the next one: the movement's month is closed for an undo.
		vi.setSystemTime(new Date("2027-02-14T15:00:00Z"));
		try {
			const error = await undoBudgetMovement(
				api,
				{ id: uuid(), target: budgetTargetOf(entry) },
				optionsFor("u5"),
			).catch((e: unknown) => e);
			expect(refusedWith(error).refusal).toEqual({
				reason: "budget_month_closed",
			});
			expect(await ledger(w)).toHaveLength(1);
		} finally {
			vi.setSystemTime(new Date("2026-11-14T15:00:00Z"));
		}
	});
});
