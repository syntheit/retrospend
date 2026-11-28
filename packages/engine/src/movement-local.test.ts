/**
 * The device's assign, move and cover over the movement world
 * (movement-test-world.ts: ARS, To assign 100_000_000, Dining Left
 * -4_450_000, in minor units), with hand-derived values. The same steps run
 * against the server in src/server/services/__tests__/
 * movement-conformance.pg.test.ts; here the cases that need a device store of
 * their own: the rows as stored, preview and undo, the body checks, a retry,
 * and a budget the device cannot read.
 *
 *   assign +10_000_000 Dining   Dining -4_450_000 to 5_550_000, To assign 90_000_000
 *   SET Dining 1_000_000        delta -9_000_000, never capped this month (B5):
 *                               Dining 5_550_000 to -3_450_000, To assign 99_000_000
 *   next month Dining carries this month's Left (5_550_000) and gets what is
 *   assigned there; of that only min(Left, assigned there, To assign gave
 *   there) goes back to To assign.
 */
import { EnvelopeError } from "@retrospend/domain/envelope/errors";
import { FIGURE_NOT_PLANNED_YET } from "@retrospend/domain/envelope/verdict";
import { describe, expect, it } from "vitest";
import { type MovementOp, movementPlanOf } from "./device/movement-book";
import { ConflictError } from "./errors";
import { LocalDb } from "./local-db";
import { MemoryStore } from "./memory-store";
import { MovementBodyError, MovementOnlineError } from "./movement-kit";
import { MOVEMENT_ASSIGN_MUTATION } from "./movement-mutations";
import {
	LAST,
	movementRow,
	movementWorld,
	NEXT,
	NOW,
	THIS,
	USER,
	type WorldOptions,
} from "./movement-test-world";
import type { AssignBody } from "./movement-write-local";
import { createDevicePreviewRunner } from "./preview";
import { deviceFigures } from "./registry";

const ID = (n: number) =>
	`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ars = (minor: number) => ({ minor, currency: "ARS" });

const world = (o: WorldOptions = {}) =>
	new MemoryStore({ rows: movementWorld(o) });

const assign = (
	n: number,
	envelopeId: string,
	amount: string,
	o: { month?: number; mode?: "add" | "set"; batch?: number } = {},
): MovementOp => ({
	kind: "assign",
	body: {
		batchId: ID(o.batch ?? 1000 + n),
		month: o.month ?? THIS,
		mode: o.mode ?? "add",
		items: [{ id: ID(n), envelopeId, amount }],
	},
});

const move = (
	n: number,
	from: string | null,
	to: string | null,
	amount: string,
	kind: "MOVE" | "COVER" | "UNASSIGN" = "MOVE",
	month = THIS,
): MovementOp => ({
	kind: "move",
	body: { id: ID(n), month, from, to, amount, kind },
});

async function write(store: MemoryStore, op: MovementOp) {
	const plan = movementPlanOf(op, { userId: USER, now: NOW });
	return new LocalDb(store).write(plan.id, plan.write);
}

const rows = (store: MemoryStore) => store.list("budgetMovements");

describe("assign, move and cover on the device", () => {
	it("books one ASSIGN row as the server stores it, and answers with Left before and after and To assign before and after", async () => {
		const store = world();
		const done = await write(store, assign(1, "dining", "100000.00"));
		expect(rows(store)).toEqual([
			{
				id: ID(1),
				bookId: "book",
				month: THIS,
				fromEnvelopeId: null,
				toEnvelopeId: "dining",
				amount: "100000",
				kind: "ASSIGN",
				batchId: ID(1001),
				revertsId: null,
				sourceExpenseId: null,
			},
		]);
		expect(done.value.envelopes).toEqual([
			{ id: "dining", before: ars(-4_450_000), after: ars(5_550_000) },
		]);
		expect(done.value.toAssign).toEqual({
			before: ars(100_000_000),
			after: ars(90_000_000),
		});
		expect(done.value.movements).toEqual([
			{
				id: ID(1),
				month: THIS,
				from: null,
				to: "dining",
				amount: ars(10_000_000),
				kind: "ASSIGN",
				batchId: ID(1001),
				revertsId: null,
				createdAt: NOW.toISOString(),
			},
		]);
	});

	it("a SET is never capped this month and may leave Left negative (B5); a SET with nothing to change writes no row", async () => {
		const store = world();
		await write(store, assign(1, "dining", "100000.00"));
		const set = await write(
			store,
			assign(2, "dining", "10000.00", { mode: "set" }),
		);
		// Assigned 10,000,000 down to 1,000,000: 9,000,000 goes back to To assign.
		expect(
			set.value.movements.map((m) => [m.kind, m.from, m.to, m.amount.minor]),
		).toEqual([["SET", "dining", null, 9_000_000]]);
		expect(set.value.envelopes).toEqual([
			{ id: "dining", before: ars(5_550_000), after: ars(-3_450_000) },
		]);
		expect(set.value.toAssign).toEqual({
			before: ars(90_000_000),
			after: ars(99_000_000),
		});
		const before = rows(store);
		const none = await write(
			store,
			assign(3, "dining", "10000.00", { mode: "set" }),
		);
		expect(none.value.movements).toEqual([]);
		expect(none.value.envelopes).toEqual([]);
		expect(rows(store)).toEqual(before);
	});

	it("moves between envelopes, covers from To assign and takes back, each capped by the domain", async () => {
		const store = world();
		await write(store, assign(1, "rent", "100000.00"));
		// Rent holds 10,000,000: 2,000,000 to Spending.
		const moved = await write(store, move(2, "rent", "spending", "20000.00"));
		expect(moved.value.envelopes).toEqual([
			{ id: "rent", before: ars(10_000_000), after: ars(8_000_000) },
			{ id: "spending", before: ars(0), after: ars(2_000_000) },
		]);
		// Cover Dining's 4,450,000 overspend from To assign (no cap on the pool).
		const covered = await write(store, {
			kind: "cover",
			body: {
				id: ID(3),
				month: THIS,
				envelopeId: "dining",
				from: null,
				amount: "44500.00",
			},
		});
		expect(covered.value.envelopes).toEqual([
			{ id: "dining", before: ars(-4_450_000), after: ars(0) },
		]);
		expect(covered.value.toAssign).toEqual({
			before: ars(90_000_000),
			after: ars(85_550_000),
		});
		expect(rows(store).find((r) => r.id === ID(3))?.kind).toBe("COVER");
		// Rent holds 8,000,000; taking back 8,000,001 is capped there.
		await expect(
			write(store, move(4, "rent", null, "80000.01", "UNASSIGN")),
		).rejects.toMatchObject({ code: "OVER_CAP", availableMinor: 8_000_000 });
	});

	it("next month takes back no more than was assigned there", async () => {
		const store = world();
		await write(store, assign(1, "dining", "100000.00"));
		const next = await write(
			store,
			assign(2, "dining", "10000.00", { month: NEXT }),
		);
		// Next month's Left carries this month's 5,550,000 and gets 1,000,000.
		expect(next.value.envelopes).toEqual([
			{ id: "dining", before: ars(5_550_000), after: ars(6_550_000) },
		]);
		await expect(
			write(store, assign(3, "dining", "-20000.00", { month: NEXT })),
		).rejects.toMatchObject({ code: "OVER_CAP", availableMinor: 1_000_000 });
		const back = await write(
			store,
			assign(4, "dining", "-10000.00", { month: NEXT }),
		);
		expect(back.value.envelopes).toEqual([
			{ id: "dining", before: ars(6_550_000), after: ars(5_550_000) },
		]);
	});

	it("a preview is the write: it answers the same and stores nothing", async () => {
		const store = world();
		const plan = movementPlanOf(assign(1, "dining", "100000.00"), {
			userId: USER,
			now: NOW,
		});
		const preview = await new LocalDb(store).preview(plan.write);
		expect(rows(store)).toEqual([]);
		expect(preview.changes.map((c) => [c.table, c.id, c.before])).toEqual([
			["budgetMovements", ID(1), null],
		]);
		const written = await new LocalDb(store).write(plan.id, plan.write);
		expect(preview.value).toEqual(written.value);
	});

	it("undo is a discard of the rows (no mirror rows), once", async () => {
		const store = world();
		const done = await write(store, assign(1, "dining", "100000.00"));
		expect(done.undo.kind).toBe("revert");
		await new LocalDb(store).undo(done.undo);
		expect(rows(store)).toEqual([]);
		await expect(new LocalDb(store).undo(done.undo)).rejects.toBeInstanceOf(
			ConflictError,
		);
		expect(rows(store)).toEqual([]);
	});
});

describe("the preview runner", () => {
	it("shows what an assign changes and what it leaves, and applies exactly that", async () => {
		const store = world();
		const runner = createDevicePreviewRunner({
			store,
			figures: deviceFigures({ clock: () => NOW }),
			actor: { userId: USER },
		});
		const input = {
			...(assign(1, "dining", "100000.00").body as AssignBody),
			userId: USER,
			now: NOW,
		};
		const preview = await runner.preview(MOVEMENT_ASSIGN_MUTATION, input);
		expect(rows(store)).toEqual([]);
		const change = (id: string) => preview.changes.find((c) => c.id === id);
		// Not planned yet 100,000,000 down by the 10,000,000 assigned; Dining's Left from -4,450,000 up by it.
		expect(change(FIGURE_NOT_PLANNED_YET)).toMatchObject({
			before: ars(100_000_000),
			after: ars(90_000_000),
			delta: ars(-10_000_000),
		});
		expect(change("envelope.left")).toMatchObject({
			before: ars(-4_450_000),
			after: ars(5_550_000),
			delta: ars(10_000_000),
		});
		const { undo, ...applied } = await runner.apply(
			MOVEMENT_ASSIGN_MUTATION,
			input,
		);
		expect(applied.changes).toEqual(preview.changes);
		expect(undo.kind).toBe("revert");
		expect(rows(store)).toHaveLength(1);
	});
});

describe("a retry and a reused id", () => {
	it("the same ids again answer as the first did, with no new rows; another amount under the same id is ID_REUSED", async () => {
		const store = world();
		const op = assign(1, "dining", "100000.00");
		await write(store, op);
		const stored = rows(store);
		const again = await write(store, op);
		expect(rows(store)).toEqual(stored);
		// Left before equals after, as the server's replay reads the book again.
		expect(again.value.envelopes).toEqual([
			{ id: "dining", before: ars(5_550_000), after: ars(5_550_000) },
		]);
		expect(again.value.toAssign.before).toEqual(again.value.toAssign.after);
		await expect(
			write(store, assign(1, "dining", "100000.01")),
		).rejects.toMatchObject({ name: "EnvelopeError", code: "ID_REUSED" });
		// An id used by another batch is reused too.
		await expect(
			write(store, assign(1, "rent", "1.00", { batch: 2000 })),
		).rejects.toMatchObject({ code: "ID_REUSED" });
	});

	// Replay comes before the month check: a retry after the month turned is the first write's answer.
	it("an assign retried after its month closed answers the first write, not MONTH_CLOSED", async () => {
		const store = world({
			startedLastMonth: true,
			closed: true,
			movements: [
				movementRow(ID(7), {
					month: LAST,
					toEnvelopeId: "dining",
					amount: "1000",
					kind: "ASSIGN",
					batchId: ID(1007),
				}),
			],
		});
		const retry = assign(7, "dining", "1000.00", {
			month: LAST,
			batch: 1007,
		});
		const again = await write(store, retry);
		expect(again.value.movements.map((m) => [m.id, m.month])).toEqual([
			[ID(7), LAST],
		]);
		expect(rows(store)).toHaveLength(1);
		// A new write in that month is refused as closed.
		await expect(
			write(store, assign(8, "dining", "1.00", { month: LAST })),
		).rejects.toMatchObject({ code: "MONTH_CLOSED" });
	});
});

describe("what the device refuses before the domain does", () => {
	it("a body the v1 schema refuses, or an amount with more digits than the currency has", async () => {
		const store = world();
		await expect(
			write(store, assign(1, "dining", "abc")),
		).rejects.toBeInstanceOf(MovementBodyError);
		await expect(
			write(store, {
				kind: "assign",
				body: {
					batchId: "not-a-uuid",
					month: THIS,
					mode: "add",
					items: [{ id: ID(1), envelopeId: "dining", amount: "1.00" }],
				},
			}),
		).rejects.toBeInstanceOf(MovementBodyError);
		// ARS has two decimals: a third is refused, never rounded.
		await expect(
			write(store, assign(2, "dining", "1.005")),
		).rejects.toMatchObject({
			message: expect.stringContaining("decimal"),
		});
		expect(rows(store)).toEqual([]);
	});

	it("a batch of several items is the server's", async () => {
		const store = world();
		await expect(
			write(store, {
				kind: "assign",
				body: {
					batchId: ID(1),
					month: THIS,
					mode: "add",
					items: [
						{ id: ID(2), envelopeId: "dining", amount: "1.00" },
						{ id: ID(3), envelopeId: "rent", amount: "1.00" },
					],
				},
			}),
		).rejects.toMatchObject({ reason: "batch" });
		await expect(
			write(store, assign(4, "dining", "1.00")).then(() => "ok"),
		).resolves.toBe("ok");
	});

	it("no book is NO_BOOK; a budget with no block or a value the app does not know is the server's", async () => {
		const noBook = movementWorld();
		noBook.budgetBooks = [];
		await expect(
			write(new MemoryStore({ rows: noBook }), assign(1, "dining", "1.00")),
		).rejects.toBeInstanceOf(EnvelopeError);
		const noBlock = movementWorld();
		noBlock.budgetSnapshot = [];
		await expect(
			write(new MemoryStore({ rows: noBlock }), assign(1, "dining", "1.00")),
		).rejects.toMatchObject({ reason: "budget_unreadable" });
		await expect(
			write(new MemoryStore({ rows: noBlock }), assign(1, "dining", "1.00")),
		).rejects.toBeInstanceOf(MovementOnlineError);
	});
});
