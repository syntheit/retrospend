/**
 * M7 PR0: assign, move, cover and undo as they behave today, through the v1
 * routes and the web's tRPC procedures with the same expectations. Tests
 * only: every line pins what main does, including what later PRs will move
 * (domain extraction, a stable refusal code on the wire, device writes).
 *
 * The world and its starting figures are in movement-characterization-fixture.ts
 * (ARS home, blue 1 USD = 1,545 ARS, Dining spent 70,900.00 from an ARS row
 * and a USD 20 row valued at blue). Amounts below are ARS minor units. Hand
 * derivation, Dining Left = assigned - spent, To assign = 1,000,000.00 minus
 * what envelopes were assigned:
 *
 *   start                      To assign 100_000_000, Dining -7_090_000
 *   assign +10_000_000 Dining  To assign  90_000_000, Dining  2_910_000
 *   take back, cap             max(0, Left) = 2_910_000 out of Dining this month
 *   SET Dining 5_000_000       delta -5_000_000 (SET is not capped this month, B5):
 *                              To assign 95_000_000, Dining -2_090_000
 *   batch Rent +5M, Dining +8M, Spending +1M: To assign 86_000_000,
 *                              Rent 5_000_000, Dining 910_000, Spending 1_000_000
 *   Left to spend = Left of Dining + Spending (the Spending group) + min(0, To assign)
 *
 * Next month (202612) Dining carries this month's Left; the most that can go
 * back to To assign there is min(Left, assigned there, To assign gave there).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { adminDb } from "~/test/pg-harness";
import { mobileFrom } from "./fixtures";
import {
	answerShape,
	ars,
	arsWorld,
	assignBody,
	figures,
	installRates,
	ledger,
	moveBody,
	NEXT,
	type Outcome,
	shape,
	THIS,
	trpcWire,
	uuid,
	v1Wire,
	type Wire,
	type World,
} from "./movement-characterization-fixture";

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

const START = {
	notPlannedYet: 100_000_000,
	leftToSpend: -7_090_000,
	left: -7_090_000,
};

/** [before, after] of each envelope the answer lists, by name. */
const lefts = (
	w: World,
	r: {
		envelopes: {
			id: string;
			before: { minor: number };
			after: { minor: number };
		}[];
	},
) =>
	Object.fromEntries(
		r.envelopes.map((e) => [
			w.names.get(e.id),
			[e.before.minor, e.after.minor],
		]),
	);

const ok = (o: Outcome) => {
	if (!o.ok) throw new Error(`refused: ${o.status} ${JSON.stringify(o.body)}`);
	return o;
};

/** The most the source held, as the domain error carries it (cause) or as the wire sends it today (v1 problem body). */
const refused = (o: Outcome) => {
	if (o.ok) throw new Error("expected a refusal");
	return o;
};

describe.each(["v1", "trpc"] as const)("movements over %s", (kind) => {
	let n = 0;
	async function setup(o: Parameters<typeof arsWorld>[0] = {}) {
		const w = await arsWorld(o);
		const wire: Wire =
			kind === "v1"
				? v1Wire(w, mobileFrom(`198.51.100.${150 + (n++ % 50)}`))
				: trpcWire(w);
		return { w, wire };
	}

	describe("assign", () => {
		it("starts from the hand-derived figures", async () => {
			const { w } = await setup();
			expect(await figures(w)).toEqual(START);
			expect(await ledger(w)).toEqual([]);
		});

		it("add: one ASSIGN row to Dining, Dining Left -7,090,000 to 2,910,000, To assign down by what was assigned", async () => {
			const { w, wire } = await setup();
			const body = assignBody(w, [["Dining", 10_000_000]]);
			const done = ok(await wire.assign(body));
			expect(done.result.movements).toEqual([
				{
					id: body.items[0]?.id,
					month: THIS,
					from: null,
					to: w.ids.Dining,
					amount: ars(10_000_000),
					kind: "ASSIGN",
					batchId: body.batchId,
					revertsId: null,
					createdAt: expect.anything(),
				},
			]);
			expect(lefts(w, done.result)).toEqual({
				Dining: [-7_090_000, 2_910_000],
			});
			expect(done.result.toAssign).toEqual({
				before: ars(100_000_000),
				after: ars(90_000_000),
			});
			expect((await ledger(w)).map(shape)).toEqual([
				["ASSIGN", null, "Dining", 10_000_000, THIS],
			]);
			expect(await figures(w)).toEqual({
				notPlannedYet: 90_000_000,
				leftToSpend: 2_910_000,
				left: 2_910_000,
			});
			expect(done.undo).toEqual(
				kind === "v1"
					? expect.any(String)
					: {
							kind: "mirror",
							mutation: "envelope.assign",
							movement: { table: "budget_movement", id: body.items[0]?.id },
						},
			);
		});

		it("preview is the same write rolled back: same answer, the three figures' deltas, nothing written", async () => {
			const { w, wire } = await setup();
			const body = assignBody(w, [["Dining", 10_000_000]]);
			const p = await wire.preview.assign(body);
			expect(
				Object.fromEntries(
					p.changes.map((c) => [c.id, (c.delta as { minor: number }).minor]),
				),
			).toMatchObject({
				"budget.notPlannedYet": -10_000_000,
				"budget.leftToSpend": 10_000_000,
				"envelope.left": 10_000_000,
			});
			expect(await ledger(w)).toEqual([]);
			expect(await figures(w)).toEqual(START);
			const done = ok(await wire.assign(body));
			expect(answerShape(p.result)).toEqual(answerShape(done.result));
			expect(p.result.movements.map((m) => m.id)).toEqual(
				done.result.movements.map((m) => m.id),
			);
		});

		it("add of a negative amount is a take back: an UNASSIGN row, capped at max(0, Left)", async () => {
			const { w, wire } = await setup();
			ok(await wire.assign(assignBody(w, [["Dining", 10_000_000]])));
			// Left is 2,910,000: one minor unit more is refused, the exact Left goes.
			const over = refused(
				await wire.assign(assignBody(w, [["Dining", -2_910_001]])),
			);
			expect(over.status).toBe(400);
			const back = ok(
				await wire.assign(assignBody(w, [["Dining", -2_910_000]])),
			);
			expect(
				back.result.movements.map((m) => [
					m.kind,
					m.from,
					m.to,
					m.amount.minor,
				]),
			).toEqual([["UNASSIGN", w.ids.Dining, null, 2_910_000]]);
			expect(lefts(w, back.result)).toEqual({ Dining: [2_910_000, 0] });
			expect(back.result.toAssign).toEqual({
				before: ars(90_000_000),
				after: ars(92_910_000),
			});
			expect(await figures(w)).toEqual({
				notPlannedYet: 92_910_000,
				leftToSpend: 0,
				left: 0,
			});
		});

		it("add of more than Not planned yet is allowed: the pool goes negative", async () => {
			const { w, wire } = await setup();
			const done = ok(
				await wire.assign(assignBody(w, [["Dining", 150_000_000]])),
			);
			expect(done.result.toAssign).toEqual({
				before: ars(100_000_000),
				after: ars(-50_000_000),
			});
			// Dining 150,000,000 - 7,090,000 = 142,910,000; Left to spend adds min(0, To assign).
			expect(await figures(w)).toEqual({
				notPlannedYet: -50_000_000,
				leftToSpend: 142_910_000 - 50_000_000,
				left: 142_910_000,
			});
		});

		it("set: writes the delta as a SET row; below what was spent it is allowed and Left goes negative (B5)", async () => {
			const { w, wire } = await setup();
			ok(await wire.assign(assignBody(w, [["Dining", 10_000_000]])));
			// Assigned 10,000,000 down to 5,000,000: delta -5,000,000, past Left (2,910,000), not capped.
			const down = ok(
				await wire.assign(
					assignBody(w, [["Dining", 5_000_000]], { mode: "set" }),
				),
			);
			expect(
				down.result.movements.map((m) => [
					m.kind,
					m.from,
					m.to,
					m.amount.minor,
					m.month,
				]),
			).toEqual([["SET", w.ids.Dining, null, 5_000_000, THIS]]);
			expect(lefts(w, down.result)).toEqual({
				Dining: [2_910_000, -2_090_000],
			});
			expect(await figures(w)).toEqual({
				notPlannedYet: 95_000_000,
				leftToSpend: -2_090_000,
				left: -2_090_000,
			});
			// Up to 12,000,000: delta +7,000,000, a SET row into Dining.
			const up = ok(
				await wire.assign(
					assignBody(w, [["Dining", 12_000_000]], { mode: "set" }),
				),
			);
			expect(
				up.result.movements.map((m) => [m.kind, m.from, m.to, m.amount.minor]),
			).toEqual([["SET", null, w.ids.Dining, 7_000_000]]);
			expect(await figures(w)).toEqual({
				notPlannedYet: 88_000_000,
				leftToSpend: 4_910_000,
				left: 4_910_000,
			});
		});

		it("batch add: three items, one batch id, one answer with every envelope's Left", async () => {
			const { w, wire } = await setup();
			const body = assignBody(w, [
				["Rent", 5_000_000],
				["Dining", 8_000_000],
				["Spending", 1_000_000],
			]);
			const done = ok(await wire.assign(body));
			expect(done.result.movements).toHaveLength(3);
			expect(new Set(done.result.movements.map((m) => m.batchId))).toEqual(
				new Set([body.batchId]),
			);
			expect(done.result.movements.map((m) => m.id).sort()).toEqual(
				body.items.map((i) => i.id).sort(),
			);
			expect(lefts(w, done.result)).toEqual({
				Rent: [0, 5_000_000],
				Dining: [-7_090_000, 910_000],
				Spending: [0, 1_000_000],
			});
			expect(done.result.toAssign).toEqual({
				before: ars(100_000_000),
				after: ars(86_000_000),
			});
			expect(await figures(w)).toEqual({
				notPlannedYet: 86_000_000,
				// Everyday envelopes only (Dining and Groceries); Rent is a bill, on its own line.
				leftToSpend: 910_000 + 1_000_000,
				left: 910_000,
			});
			if (kind === "v1") expect(done.undo).toEqual(expect.any(String));
			else {
				// The rows come back in id order, which is random: compare as a set.
				const token = done.undo as {
					kind: string;
					mutation: string;
					rows: { table: string; id: string }[];
				};
				expect([token.kind, token.mutation]).toEqual([
					"revert",
					"envelope.assign",
				]);
				expect(new Set(token.rows.map((r) => `${r.table}:${r.id}`))).toEqual(
					new Set(body.items.map((i) => `budget_movement:${i.id}`)),
				);
			}
		});

		it("batch is atomic: one item over its cap refuses the batch and writes nothing", async () => {
			const { w, wire } = await setup();
			// Dining Left is -7,090,000, so max(0, Left) = 0 and any take back is refused.
			const o = refused(
				await wire.assign(
					assignBody(w, [
						["Rent", 5_000_000],
						["Dining", -100],
					]),
				),
			);
			expect(o.status).toBe(400);
			expect(await ledger(w)).toEqual([]);
			expect(await figures(w)).toEqual(START);
		});

		it("batch set: an item already at its amount writes no row; the answer lists only moved envelopes", async () => {
			const { w, wire } = await setup();
			ok(
				await wire.assign(
					assignBody(w, [
						["Rent", 5_000_000],
						["Dining", 8_000_000],
						["Spending", 1_000_000],
					]),
				),
			);
			const done = ok(
				await wire.assign(
					assignBody(
						w,
						[
							["Rent", 3_000_000],
							["Dining", 10_000_000],
							["Spending", 1_000_000],
						],
						{ mode: "set" },
					),
				),
			);
			const rows = done.result.movements.map((m) => [
				m.kind,
				m.from === null ? null : w.names.get(m.from),
				m.to === null ? null : w.names.get(m.to),
				m.amount.minor,
			]);
			expect(rows).toHaveLength(2);
			expect(rows).toEqual(
				expect.arrayContaining([
					["SET", "Rent", null, 2_000_000],
					["SET", null, "Dining", 2_000_000],
				]),
			);
			expect(lefts(w, done.result)).toEqual({
				Rent: [5_000_000, 3_000_000],
				Dining: [910_000, 2_910_000],
			});
			expect(done.result.toAssign).toEqual({
				before: ars(86_000_000),
				after: ars(86_000_000),
			});
			expect(
				await adminDb.budgetMovement.count({ where: { bookId: w.bookId } }),
			).toBe(5);
		});
	});

	describe("move, cover, take back", () => {
		it("MOVE: Dining to Rent leaves To assign alone and moves both Lefts", async () => {
			const { w, wire } = await setup();
			ok(await wire.assign(assignBody(w, [["Dining", 10_000_000]])));
			const body = moveBody(w, "Dining", "Rent", 2_000_000);
			const done = ok(await wire.move(body));
			expect(done.result.movements).toEqual([
				{
					id: body.id,
					month: THIS,
					from: w.ids.Dining,
					to: w.ids.Rent,
					amount: ars(2_000_000),
					kind: "MOVE",
					batchId: null,
					revertsId: null,
					createdAt: expect.anything(),
				},
			]);
			expect(lefts(w, done.result)).toEqual({
				Dining: [2_910_000, 910_000],
				Rent: [0, 2_000_000],
			});
			expect(done.result.toAssign).toEqual({
				before: ars(90_000_000),
				after: ars(90_000_000),
			});
			expect(await figures(w)).toEqual({
				notPlannedYet: 90_000_000,
				leftToSpend: 910_000,
				left: 910_000,
			});
		});

		it("MOVE preview equals the write", async () => {
			const { w, wire } = await setup();
			ok(await wire.assign(assignBody(w, [["Dining", 10_000_000]])));
			const body = moveBody(w, "Dining", "Rent", 2_000_000);
			const p = await wire.preview.move(body);
			expect(await ledger(w)).toHaveLength(1);
			const done = ok(await wire.move(body));
			expect(answerShape(p.result)).toEqual(answerShape(done.result));
		});

		it("the cap is max(0, Left): one minor unit over is refused, the whole Left goes", async () => {
			const { w, wire } = await setup();
			ok(await wire.assign(assignBody(w, [["Dining", 10_000_000]])));
			const over = refused(
				await wire.move(moveBody(w, "Dining", "Rent", 2_910_001)),
			);
			expect(over.status).toBe(400);
			expect(await ledger(w)).toHaveLength(1);
			const all = ok(await wire.move(moveBody(w, "Dining", "Rent", 2_910_000)));
			expect(lefts(w, all.result)).toEqual({
				Dining: [2_910_000, 0],
				Rent: [0, 2_910_000],
			});
		});

		it("an overspent envelope holds nothing to move: the cap is 0, not its negative Left", async () => {
			const { w, wire } = await setup();
			const o = refused(await wire.move(moveBody(w, "Dining", "Rent", 1)));
			expect(o.status).toBe(400);
			expect(await ledger(w)).toEqual([]);
		});

		it("UNASSIGN (a move to To assign): capped at Left this month", async () => {
			const { w, wire } = await setup();
			ok(await wire.assign(assignBody(w, [["Dining", 10_000_000]])));
			refused(
				await wire.move(moveBody(w, "Dining", null, 2_910_001, "UNASSIGN")),
			);
			const done = ok(
				await wire.move(moveBody(w, "Dining", null, 2_910_000, "UNASSIGN")),
			);
			expect(
				done.result.movements.map((m) => [
					m.kind,
					m.from,
					m.to,
					m.amount.minor,
				]),
			).toEqual([["UNASSIGN", w.ids.Dining, null, 2_910_000]]);
			expect(done.result.toAssign).toEqual({
				before: ars(90_000_000),
				after: ars(92_910_000),
			});
		});

		it("cover with cover(): from To assign, Dining -7,090,000 to 0, the pool pays", async () => {
			const { w, wire } = await setup();
			const body = {
				id: uuid(),
				month: THIS,
				envelopeId: w.ids.Dining as string,
				from: null,
				amountMinor: 7_090_000,
			};
			const done = ok(await wire.cover(body));
			expect(
				done.result.movements.map((m) => [
					m.kind,
					m.from,
					m.to,
					m.amount.minor,
					m.batchId,
				]),
			).toEqual([["COVER", null, w.ids.Dining, 7_090_000, null]]);
			expect(lefts(w, done.result)).toEqual({ Dining: [-7_090_000, 0] });
			expect(done.result.toAssign).toEqual({
				before: ars(100_000_000),
				after: ars(92_910_000),
			});
			expect(await figures(w)).toEqual({
				notPlannedYet: 92_910_000,
				leftToSpend: 0,
				left: 0,
			});
		});

		it("cover from To assign may pay more than the overspend, and more than the pool holds", async () => {
			const { w, wire } = await setup();
			// Dining is 7,090,000 short; covering 8,000,000 leaves it 910,000 ahead.
			const over = ok(
				await wire.cover({
					id: uuid(),
					month: THIS,
					envelopeId: w.ids.Dining as string,
					from: null,
					amountMinor: 8_000_000,
				}),
			);
			expect(lefts(w, over.result)).toEqual({ Dining: [-7_090_000, 910_000] });
			// A source of To assign has no cap at all: 200,000,000 against 92,000,000 left in the pool.
			const beyond = ok(
				await wire.cover({
					id: uuid(),
					month: THIS,
					envelopeId: w.ids.Dining as string,
					from: null,
					amountMinor: 200_000_000,
				}),
			);
			expect(beyond.result.toAssign).toEqual({
				before: ars(92_000_000),
				after: ars(-108_000_000),
			});
		});

		it("cover from another envelope is capped at that envelope's Left", async () => {
			const { w, wire } = await setup();
			ok(await wire.assign(assignBody(w, [["Rent", 5_000_000]])));
			const cover = (amountMinor: number) => ({
				id: uuid(),
				month: THIS,
				envelopeId: w.ids.Dining as string,
				from: w.ids.Rent as string,
				amountMinor,
			});
			const o = refused(await wire.cover(cover(7_090_000)));
			expect(o.status).toBe(400);
			const done = ok(await wire.cover(cover(5_000_000)));
			expect(done.result.movements.map((m) => [m.kind, m.from, m.to])).toEqual([
				["COVER", w.ids.Rent, w.ids.Dining],
			]);
			expect(lefts(w, done.result)).toEqual({
				Rent: [5_000_000, 0],
				Dining: [-7_090_000, -2_090_000],
			});
			// To assign was only touched by the assign to Rent: 100,000,000 - 5,000,000.
			expect(done.result.toAssign).toEqual({
				before: ars(95_000_000),
				after: ars(95_000_000),
			});
		});

		it("a COVER move written through move() lands like cover()", async () => {
			const { w, wire } = await setup();
			const done = ok(
				await wire.move(moveBody(w, null, "Dining", 7_090_000, "COVER")),
			);
			expect(
				done.result.movements.map((m) => [
					m.kind,
					m.from,
					m.to,
					m.amount.minor,
				]),
			).toEqual([["COVER", null, w.ids.Dining, 7_090_000]]);
		});

		it("cover preview equals the write", async () => {
			const { w, wire } = await setup();
			const body = {
				id: uuid(),
				month: THIS,
				envelopeId: w.ids.Dining as string,
				from: null,
				amountMinor: 7_090_000,
			};
			const p = await wire.preview.cover(body);
			expect(await ledger(w)).toEqual([]);
			expect(answerShape(p.result)).toEqual(
				answerShape(ok(await wire.cover(body)).result),
			);
		});
	});

	describe("next month: take back is capped at what was assigned there (takeBackCap)", () => {
		/** Dining carries 2,910,000 into next month; nothing is assigned there yet. */
		async function carried() {
			const s = await setup();
			ok(await s.wire.assign(assignBody(s.w, [["Dining", 10_000_000]])));
			return s;
		}

		it("nothing assigned next month: the carry cannot go back to To assign, available 0", async () => {
			const { w, wire } = await carried();
			const o = refused(
				await wire.move(moveBody(w, "Dining", null, 1, "UNASSIGN", NEXT)),
			);
			expect(o.status).toBe(400);
			expect(
				await adminDb.budgetMovement.count({
					where: { bookId: w.bookId, month: NEXT },
				}),
			).toBe(0);
		});

		it("assigned 4,000,000 next month: at most 4,000,000 goes back although Left there is 6,910,000", async () => {
			const { w, wire } = await carried();
			const added = ok(
				await wire.assign(
					assignBody(w, [["Dining", 4_000_000]], { month: NEXT }),
				),
			);
			// Next month Dining: carry 2,910,000 + assigned 4,000,000.
			expect(lefts(w, added.result)).toEqual({
				Dining: [2_910_000, 6_910_000],
			});
			refused(
				await wire.move(
					moveBody(w, "Dining", null, 4_000_001, "UNASSIGN", NEXT),
				),
			);
			const back = ok(
				await wire.move(
					moveBody(w, "Dining", null, 4_000_000, "UNASSIGN", NEXT),
				),
			);
			expect(lefts(w, back.result)).toEqual({ Dining: [6_910_000, 2_910_000] });
		});

		it("assign add of a negative amount next month is capped the same way", async () => {
			const { w, wire } = await carried();
			ok(
				await wire.assign(
					assignBody(w, [["Dining", 4_000_000]], { month: NEXT }),
				),
			);
			refused(
				await wire.assign(
					assignBody(w, [["Dining", -4_000_001]], { month: NEXT }),
				),
			);
			ok(
				await wire.assign(
					assignBody(w, [["Dining", -4_000_000]], { month: NEXT }),
				),
			);
		});

		it("SET next month: down to 0 takes back exactly the assigned money, and a SET to the amount already there writes nothing", async () => {
			const { w, wire } = await carried();
			ok(
				await wire.assign(
					assignBody(w, [["Dining", 4_000_000]], { month: NEXT }),
				),
			);
			const down = ok(
				await wire.assign(
					assignBody(w, [["Dining", 0]], { month: NEXT, mode: "set" }),
				),
			);
			expect(
				down.result.movements.map((m) => [m.kind, m.amount.minor, m.month]),
			).toEqual([["SET", 4_000_000, NEXT]]);
			const none = ok(
				await wire.assign(
					assignBody(w, [["Dining", 0]], { month: NEXT, mode: "set" }),
				),
			);
			expect(none.result.movements).toEqual([]);
		});

		it("the cap also stops at what To assign gave next month in total: money moved in from Rent's carry cannot go back", async () => {
			const { w, wire } = await setup();
			ok(
				await wire.assign(
					assignBody(w, [
						["Dining", 10_000_000],
						["Rent", 5_000_000],
					]),
				),
			);
			// Next month: Rent's carried 5,000,000 moves to Dining. Dining assigned there 3,000,000, from no pool money.
			const moved = ok(
				await wire.move(moveBody(w, "Rent", "Dining", 3_000_000, "MOVE", NEXT)),
			);
			expect(lefts(w, moved.result)).toEqual({
				Rent: [5_000_000, 2_000_000],
				Dining: [2_910_000, 5_910_000],
			});
			// min(Left 5,910,000, assigned 3,000,000, pool gave 0) = 0.
			const o = refused(
				await wire.move(moveBody(w, "Dining", null, 1, "UNASSIGN", NEXT)),
			);
			expect(o.status).toBe(400);
			// SET is capped next month too (it is not this month): down to 0 takes back 3,000,000.
			const set = refused(
				await wire.assign(
					assignBody(w, [["Dining", 0]], { month: NEXT, mode: "set" }),
				),
			);
			expect(set.status).toBe(400);
		});
	});
});
