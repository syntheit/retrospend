/**
 * M7 PR0: undo of movements, and a paused book, as they behave today, over v1
 * (POST /budget/movements/undo) and tRPC (envelope.undo). Tests only.
 *
 * Same world as movement-writes-characterization (ARS, blue 1,545, Dining
 * spent 7,090,000 minor, To assign 100_000_000). By hand:
 *
 *   undo is an exact mirror: from = the original's to, to = its from, same
 *   amount and month, kind UNDO, batchId = the undo's own id, revertsId = the
 *   original's id. This month nothing caps it, so it can take an envelope
 *   below zero. Next month it may not hand carried money back to To assign
 *   (takeBackCap).
 *   Rule batch: 20% of a money in of 1,000,000.00 = 200,000.00 to Rent
 *   (20_000_000), To assign 100_000_000 + 100_000_000 - 20_000_000 =
 *   180_000_000. Edited to 1,500,000.00 the delta batch is +10_000_000 (Rent
 *   30_000_000, To assign 220_000_000); undoing that batch also takes back the
 *   first one: Rent 0, To assign 100_000_000 + 150_000_000 = 250_000_000.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { userTransaction } from "~/server/db-tx";
import { archiveEnvelopeMutation } from "~/server/services/envelope/crud.mutation";
import { getMonth } from "~/server/services/envelope/read.service";
import { createRule } from "~/server/services/envelope/rule-crud.service";
import { forUser } from "~/server/services/preview";
import { adminDb, fixtureDb } from "~/test/pg-harness";
import { Prisma } from "~prisma";
import { asMobile, call } from "../../core/__tests__/harness";
import { mobileFrom } from "./fixtures";
import {
	answerShape,
	ars,
	arsWorld,
	assignBody,
	BLUE,
	figures,
	installRates,
	ledger,
	moveBody,
	NEXT,
	type Outcome,
	says,
	shape,
	shapes,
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

const ok = (o: Outcome) => {
	if (!o.ok) throw new Error(`refused: ${o.status} ${JSON.stringify(o.body)}`);
	return o;
};
const refused = (o: Outcome) => {
	if (o.ok) throw new Error("expected a refusal");
	return o;
};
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
const undoOf = (target: { movementId: string } | { batchId: string }) => ({
	id: uuid(),
	target,
});

describe.each(["v1", "trpc"] as const)("undo over %s", (kind) => {
	let n = 0;
	async function setup(o: Parameters<typeof arsWorld>[0] = {}) {
		const w = await arsWorld(o);
		const wire: Wire =
			kind === "v1"
				? v1Wire(w, mobileFrom(`198.51.100.${200 + (n++ % 40)}`))
				: trpcWire(w);
		return { w, wire };
	}

	it("a single assign: an exact mirror row, Left and To assign back to the start", async () => {
		const { w, wire } = await setup();
		const made = ok(await wire.assign(assignBody(w, [["Dining", 10_000_000]])));
		const original = made.result.movements[0]?.id as string;
		const input = undoOf({ movementId: original });
		const done = ok(await wire.undo(input));
		expect(done.result.movements).toEqual([
			{
				id: expect.any(String),
				month: THIS,
				from: w.ids.Dining,
				to: null,
				amount: ars(10_000_000),
				kind: "UNDO",
				batchId: input.id,
				revertsId: original,
				createdAt: expect.anything(),
			},
		]);
		expect(done.result.movements[0]?.id).not.toBe(original);
		expect(lefts(w, done.result)).toEqual({ Dining: [2_910_000, -7_090_000] });
		expect(done.result.toAssign).toEqual({
			before: ars(90_000_000),
			after: ars(100_000_000),
		});
		expect(await figures(w)).toEqual(START);
		expect(shapes(await ledger(w))).toEqual(
			shapes([
				{
					kind: "ASSIGN",
					from: null,
					to: "Dining",
					minor: 10_000_000,
					month: THIS,
				},
				{
					kind: "UNDO",
					from: "Dining",
					to: null,
					minor: 10_000_000,
					month: THIS,
				},
			]),
		);
	});

	it("a batch undoes as one: every row mirrored under one batch id", async () => {
		const { w, wire } = await setup();
		const body = assignBody(w, [
			["Rent", 5_000_000],
			["Dining", 8_000_000],
			["Spending", 1_000_000],
		]);
		ok(await wire.assign(body));
		const input = undoOf({ batchId: body.batchId });
		const done = ok(await wire.undo(input));
		expect(done.result.movements).toHaveLength(3);
		expect(new Set(done.result.movements.map((m) => m.batchId))).toEqual(
			new Set([input.id]),
		);
		expect(done.result.movements.map((m) => m.revertsId).sort()).toEqual(
			body.items.map((i) => i.id).sort(),
		);
		expect(
			done.result.movements.every((m) => m.kind === "UNDO" && m.to === null),
		).toBe(true);
		expect(lefts(w, done.result)).toEqual({
			Rent: [5_000_000, 0],
			Dining: [910_000, -7_090_000],
			Spending: [1_000_000, 0],
		});
		expect(await figures(w)).toEqual(START);
	});

	it("a MOVE: the mirror runs back from the target to the source", async () => {
		const { w, wire } = await setup();
		ok(await wire.assign(assignBody(w, [["Dining", 10_000_000]])));
		const moved = ok(await wire.move(moveBody(w, "Dining", "Rent", 2_000_000)));
		const done = ok(
			await wire.undo(
				undoOf({ movementId: moved.result.movements[0]?.id as string }),
			),
		);
		expect(
			done.result.movements.map((m) => [m.kind, m.from, m.to, m.amount.minor]),
		).toEqual([["UNDO", w.ids.Rent, w.ids.Dining, 2_000_000]]);
		expect(lefts(w, done.result)).toEqual({
			Dining: [910_000, 2_910_000],
			Rent: [2_000_000, 0],
		});
	});

	it("the preview of an undo is the same write rolled back", async () => {
		const { w, wire } = await setup();
		const made = ok(await wire.assign(assignBody(w, [["Dining", 10_000_000]])));
		const input = undoOf({
			movementId: made.result.movements[0]?.id as string,
		});
		const p = await wire.preview.undo(input);
		expect(await ledger(w)).toHaveLength(1);
		expect(await figures(w)).toMatchObject({ left: 2_910_000 });
		const done = ok(await wire.undo(input));
		expect(answerShape(p.result)).toEqual(answerShape(done.result));
	});

	it("this month nothing caps an undo: taking back an assign whose money moved out leaves Left negative", async () => {
		const { w, wire } = await setup();
		const made = ok(await wire.assign(assignBody(w, [["Dining", 10_000_000]])));
		ok(await wire.move(moveBody(w, "Dining", "Rent", 2_910_000)));
		// Dining holds 0; undoing the 10,000,000 assign takes it to -10,000,000 (7,090,000 spent and 2,910,000 moved out).
		const done = ok(
			await wire.undo(
				undoOf({ movementId: made.result.movements[0]?.id as string }),
			),
		);
		expect(lefts(w, done.result)).toEqual({ Dining: [0, -10_000_000] });
		expect(done.result.toAssign).toEqual({
			before: ars(90_000_000),
			after: ars(100_000_000),
		});
	});

	it("an undo cannot be undone; a second undo of the same movement is ALREADY_UNDONE", async () => {
		const { w, wire } = await setup();
		const made = ok(await wire.assign(assignBody(w, [["Dining", 10_000_000]])));
		const original = made.result.movements[0]?.id as string;
		const first = ok(await wire.undo(undoOf({ movementId: original })));
		// Undoing the undo row: refused as INVALID, checked before ALREADY_UNDONE.
		const ofUndo = refused(
			await wire.undo(
				undoOf({ movementId: first.result.movements[0]?.id as string }),
			),
		);
		expect(ofUndo.status).toBe(400);
		expect(says(ofUndo)).toBe("an undo cannot be undone");
		// Another device undoing the same movement under its own id.
		const again = refused(await wire.undo(undoOf({ movementId: original })));
		expect(again.status).toBe(409);
		expect(says(again)).toBe("that change was already undone");
		expect(await ledger(w)).toHaveLength(2);
	});

	it("an undo of a movement whose month has closed is refused (MONTH_CLOSED)", async () => {
		const { w, wire } = await setup();
		const made = ok(await wire.assign(assignBody(w, [["Dining", 10_000_000]])));
		// December 10 in Buenos Aires: the current month is 202612, 202611 has closed.
		vi.setSystemTime(new Date("2026-12-10T15:00:00Z"));
		const o = refused(
			await wire.undo(
				undoOf({ movementId: made.result.movements[0]?.id as string }),
			),
		);
		expect(o.status).toBe(400);
		expect(says(o)).toBe("that month has closed");
		expect(await ledger(w)).toHaveLength(1);
	});

	it("a next-month movement undoes once its month is current, with no next-month cap", async () => {
		const { w, wire } = await setup();
		const made = ok(
			await wire.assign(
				assignBody(w, [["Dining", 4_000_000]], { month: NEXT }),
			),
		);
		vi.setSystemTime(new Date("2026-12-10T15:00:00Z"));
		const done = ok(
			await wire.undo(
				undoOf({ movementId: made.result.movements[0]?.id as string }),
			),
		);
		expect(
			done.result.movements.map((m) => [
				m.kind,
				m.from,
				m.to,
				m.amount.minor,
				m.month,
			]),
		).toEqual([["UNDO", w.ids.Dining, null, 4_000_000, NEXT]]);
	});

	it("next month the mirror may not hand carried money back to To assign: the cap applies to an undo", async () => {
		const { w, wire } = await setup();
		ok(await wire.assign(assignBody(w, [["Dining", 10_000_000]])));
		const next = ok(
			await wire.assign(
				assignBody(w, [["Dining", 4_000_000]], { month: NEXT }),
			),
		);
		// Dining next month: carry 2,910,000 + 4,000,000, then all 4,000,000 moves to Rent there.
		ok(await wire.move(moveBody(w, "Dining", "Rent", 4_000_000, "MOVE", NEXT)));
		// Undoing the assign now hands 4,000,000 back, but min(Left 2,910,000, assigned 0, pool gave 4,000,000) = 0.
		const o = refused(
			await wire.undo(
				undoOf({ movementId: next.result.movements[0]?.id as string }),
			),
		);
		expect(o.status).toBe(400);
		expect(says(o)).toBe("that is more than the envelope holds");
		expect(
			await adminDb.budgetMovement.count({
				where: { bookId: w.bookId, kind: "UNDO" },
			}),
		).toBe(0);
	});

	it("an envelope edit's movements are refused: only the edit's own undo puts it all back", async () => {
		const { w, wire } = await setup();
		ok(await wire.assign(assignBody(w, [["Rent", 5_000_000]])));
		const changeId = randomUUID();
		await forUser(w.userId).apply(archiveEnvelopeMutation, {
			id: changeId,
			envelopeId: w.ids.Rent as string,
		});
		const archive = (await ledger(w)).find((r) => r.kind === "ARCHIVE");
		expect(archive).toMatchObject({
			from: "Rent",
			to: null,
			minor: 5_000_000,
			batchId: changeId,
		});
		for (const target of [
			{ batchId: changeId },
			{ movementId: archive?.id as string },
		]) {
			const o = refused(await wire.undo(undoOf(target)));
			expect(o.status).toBe(400);
			expect(says(o)).toBe(
				"this belongs to an envelope edit: undo the edit instead (envelope.undoChange)",
			);
		}
		expect(await ledger(w)).toHaveLength(2);
	});

	it("undoing a rule batch also takes back the money in's other rule batches and marks the row's rules skipped", async () => {
		const { w, wire } = await setup();
		await userTransaction(adminDb, w.userId, (tx) =>
			createRule(
				tx,
				w.userId,
				{
					id: randomUUID(),
					name: "Save",
					match: { kind: "ANY" },
					action: { kind: "PERCENT", basisPoints: 2_000 },
					envelopeId: w.ids.Rent as string,
				},
				new Date(Date.now() - 60_000),
			),
		);
		const income = await fixtureDb.expense.create({
			data: {
				userId: w.userId,
				title: "Salary",
				amount: new Prisma.Decimal(1_000_000),
				currency: "ARS",
				date: new Date("2026-11-10T15:00:00Z"),
				categoryId: null,
				amountInUSD: new Prisma.Decimal(1_000_000).div(BLUE).toDecimalPlaces(8),
				exchangeRate: new Prisma.Decimal(BLUE),
				pricingSource: "MANUAL",
				direction: "IN",
				entryKind: "STANDARD",
				inType: "INCOME",
			},
		});
		await getMonth(w.userId);
		expect((await ledger(w)).map(shape)).toEqual([
			["RULE", null, "Rent", 20_000_000, THIS],
		]);
		expect(await figures(w)).toMatchObject({ notPlannedYet: 180_000_000 });
		// An edit to 1,500,000.00 runs the rule again for the difference.
		await fixtureDb.expense.update({
			where: { id: income.id },
			data: {
				amount: new Prisma.Decimal(1_500_000),
				amountInUSD: new Prisma.Decimal(1_500_000).div(BLUE).toDecimalPlaces(8),
			},
		});
		await getMonth(w.userId);
		// Both rows carry the app's (fake) clock, so the ledger's order between them is by id: find each by amount.
		const rows = await ledger(w);
		expect(rows.map(shape).sort((x, y) => x[3] - y[3])).toEqual([
			["RULE", null, "Rent", 10_000_000, THIS],
			["RULE", null, "Rent", 20_000_000, THIS],
		]);
		const first = rows.find((r) => r.minor === 20_000_000);
		const delta = rows.find((r) => r.minor === 10_000_000);
		expect(first?.batchId).not.toBe(delta?.batchId);
		expect(await figures(w)).toMatchObject({ notPlannedYet: 220_000_000 });

		const input = undoOf({ batchId: delta?.batchId as string });
		const done = ok(await wire.undo(input));
		// The delta batch and the money in's other standing batch, each mirrored under the undo's id.
		expect(
			done.result.movements
				.map((m) => [
					m.kind,
					m.from,
					m.to,
					m.amount.minor,
					m.month,
					m.batchId,
					m.revertsId,
				])
				.sort((x, y) => Number(x[3]) - Number(y[3])),
		).toEqual([
			["UNDO", w.ids.Rent, null, 10_000_000, THIS, input.id, delta?.id],
			["UNDO", w.ids.Rent, null, 20_000_000, THIS, input.id, first?.id],
		]);
		expect(lefts(w, done.result)).toEqual({ Rent: [30_000_000, 0] });
		expect(done.result.toAssign).toEqual({
			before: ars(220_000_000),
			after: ars(250_000_000),
		});
		await expect(
			adminDb.incomeRuleRun.findUnique({ where: { expenseId: income.id } }),
		).resolves.toMatchObject({ skipped: true, batchId: null });
		// Skipped: reading again writes no new rule money.
		await getMonth(w.userId);
		expect(await ledger(w)).toHaveLength(4);
		expect(await figures(w)).toMatchObject({ notPlannedYet: 250_000_000 });
	});
});

describe.each(["v1", "trpc"] as const)("a paused book over %s", (kind) => {
	it("movements still write: movement.service has no paused check", async () => {
		const w = await arsWorld();
		const wire: Wire =
			kind === "v1" ? v1Wire(w, mobileFrom("198.51.100.249")) : trpcWire(w);
		const paused = await call("/budget/pause", {
			method: "POST",
			headers: await asMobile(w.userId),
			body: {},
			idempotent: true,
		});
		expect(paused.status).toBe(200);
		await expect(
			adminDb.budgetBook.findUniqueOrThrow({ where: { id: w.bookId } }),
		).resolves.toMatchObject({ pausedAt: expect.any(Date) });

		const assigned = ok(
			await wire.assign(assignBody(w, [["Dining", 10_000_000]])),
		);
		expect(lefts(w, assigned.result)).toEqual({
			Dining: [-7_090_000, 2_910_000],
		});
		const moved = ok(await wire.move(moveBody(w, "Dining", "Rent", 2_000_000)));
		expect(lefts(w, moved.result)).toEqual({
			Dining: [2_910_000, 910_000],
			Rent: [0, 2_000_000],
		});
		const covered = ok(
			await wire.cover({
				id: uuid(),
				month: THIS,
				envelopeId: w.ids.Dining as string,
				from: w.ids.Rent as string,
				amountMinor: 1_000_000,
			}),
		);
		expect(lefts(w, covered.result)).toEqual({
			Rent: [2_000_000, 1_000_000],
			Dining: [910_000, 1_910_000],
		});
		ok(
			await wire.undo(
				undoOf({ movementId: assigned.result.movements[0]?.id as string }),
			),
		);
		expect(shapes(await ledger(w))).toEqual(
			shapes([
				{
					kind: "ASSIGN",
					from: null,
					to: "Dining",
					minor: 10_000_000,
					month: THIS,
				},
				{
					kind: "MOVE",
					from: "Dining",
					to: "Rent",
					minor: 2_000_000,
					month: THIS,
				},
				{
					kind: "COVER",
					from: "Rent",
					to: "Dining",
					minor: 1_000_000,
					month: THIS,
				},
				{
					kind: "UNDO",
					from: "Dining",
					to: null,
					minor: 10_000_000,
					month: THIS,
				},
			]),
		);
	});
});
