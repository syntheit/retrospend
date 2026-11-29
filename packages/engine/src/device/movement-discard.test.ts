/**
 * Discarding an unsent movement entry (movement-discard.ts), over the
 * movement world (movement-test-world.ts: Dining Left -4_450_000, To assign
 * 100_000_000, minor units). Hand-derived:
 *
 *   queue: M1 assign +10_000_000 Dining    Dining Left 5_550_000
 *          M2 move 5_000_000 Dining to Rent (needs M1: without it Dining
 *          holds nothing, max(0, -4_450_000) = 0)
 *   so M1 cannot be discarded while M2 waits behind it, and M2 can.
 *
 *   stacked SETs: M1 +10_000_000, M2 SET Dining 5_000_000 (delta -5_000_000,
 *   Left 550_000), M3 move 500_000 Dining to Rent. Without M1 the SET still
 *   lands on 5_000_000 (delta +5_000_000, Left 550_000), so M3 still fits and
 *   M1 can go. Keeping the booked -5_000_000 instead would leave Dining at
 *   -9_450_000 and refuse M3.
 */
import { describe, expect, it } from "vitest";
import { MemoryStore } from "../memory-store";
import {
	movementRow,
	movementWorld,
	NEXT,
	NOW,
	THIS,
	USER,
	type WorldOptions,
} from "../movement-test-world";
import { discardMovement } from "./movement-discard";
import type { PendingEntry } from "./pending";

const ID = (n: number) =>
	`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const WHO = { userId: USER, now: NOW };

const entry = (
	clientId: string,
	o: Partial<PendingEntry> = {},
): PendingEntry => ({
	clientId,
	entity: "budgetMovements",
	targetId: clientId,
	payload: {},
	bookedAt: NOW.getTime(),
	changes: [],
	changed: [],
	parked: false,
	...o,
});

const queued = (
	clientId: string,
	row: Parameters<typeof movementRow>[1],
	o: Partial<PendingEntry> = {},
	/** A SET's target: the Assigned it was asked to reach. */
	target?: number,
) =>
	entry(clientId, {
		changes: [
			{
				table: "budgetMovements",
				id: clientId,
				before: null,
				after: movementRow(clientId, row),
				...(target === undefined ? {} : { target }),
			},
		],
		...o,
	});

const discard = (
	entries: PendingEntry[],
	clientId: string,
	world: WorldOptions = {},
) =>
	discardMovement(
		new MemoryStore({ rows: movementWorld(world) }),
		entries,
		1,
		clientId,
		WHO,
	);

// 10,000,000 minor is ARS 100,000.00.
const m1 = queued(ID(1), { toEnvelopeId: "dining", amount: "100000" });
const m2 = queued(ID(2), {
	fromEnvelopeId: "dining",
	toEnvelopeId: "rent",
	amount: "50000",
	kind: "MOVE",
});

describe("discarding an unsent movement", () => {
	it("is refused while a later queued movement draws on its money, and allowed once that one is gone", async () => {
		expect(await discard([m1, m2], ID(1))).toEqual({
			kind: "dependent",
			entries: [ID(2)],
		});
		// The later one depends on nothing queued after it.
		expect(await discard([m1, m2], ID(2))).toEqual({ kind: "ok" });
		expect(await discard([m1], ID(1))).toEqual({ kind: "ok" });
	});

	it("allows it when the later movement does not draw on it", async () => {
		const other = queued(ID(3), { toEnvelopeId: "rent", amount: "1000" });
		expect(await discard([m1, other], ID(1))).toEqual({ kind: "ok" });
		// A later assign takes from no envelope: nothing to cap.
		const assignOnTop = queued(ID(4), { toEnvelopeId: "dining", amount: "10" });
		expect(await discard([m1, assignOnTop], ID(1))).toEqual({ kind: "ok" });
	});

	it("reruns a later SET to the amount it was booked to reach, not the delta it booked", async () => {
		const set = queued(
			ID(2),
			{
				fromEnvelopeId: "dining",
				toEnvelopeId: null,
				amount: "50000",
				kind: "SET",
			},
			{},
			5_000_000,
		);
		const m3 = queued(ID(3), {
			fromEnvelopeId: "dining",
			toEnvelopeId: "rent",
			amount: "5000",
			kind: "MOVE",
		});
		// Without M1 the SET lands on 5,000,000 again (delta +5,000,000), Left 550,000: M3 fits.
		expect(await discard([m1, set, m3], ID(1))).toEqual({ kind: "ok" });
		// Discarding the SET instead leaves Dining at 5,550,000: M3 fits too.
		expect(await discard([m1, set, m3], ID(2))).toEqual({ kind: "ok" });
		// A bigger move after the SET needs it.
		const big = queued(ID(5), {
			fromEnvelopeId: "dining",
			toEnvelopeId: "rent",
			amount: "5500",
			kind: "MOVE",
		});
		// With M1 and the SET Left is 550,000 and 550,000 fits; without the SET, 5,550,000 fits.
		expect(await discard([m1, set, big], ID(1))).toEqual({ kind: "ok" });
	});

	// The cap is the domain's, to the minor unit: Rent holds 1_000 (pulled), X adds 1, the move takes 1_001.
	it("is refused when the later move is over the cap by one minor unit", async () => {
		const world = {
			movements: [
				movementRow(ID(9), {
					toEnvelopeId: "rent",
					amount: "10",
					batchId: ID(1009),
				}),
			],
		};
		const x = queued(ID(1), { toEnvelopeId: "rent", amount: "0.01" });
		const exact = queued(ID(2), {
			fromEnvelopeId: "rent",
			toEnvelopeId: "spending",
			amount: "10.01",
			kind: "MOVE",
		});
		expect(await discard([x, exact], ID(1), world)).toEqual({
			kind: "dependent",
			entries: [ID(2)],
		});
		const fits = queued(ID(3), {
			fromEnvelopeId: "rent",
			toEnvelopeId: "spending",
			amount: "10.00",
			kind: "MOVE",
		});
		expect(await discard([x, fits], ID(1), world)).toEqual({ kind: "ok" });
	});

	it("a SET with no target (booked before targets were kept) is run as booked", async () => {
		const set = queued(ID(2), {
			fromEnvelopeId: "dining",
			toEnvelopeId: null,
			amount: "50000",
			kind: "SET",
		});
		const m3 = queued(ID(3), {
			fromEnvelopeId: "dining",
			toEnvelopeId: "rent",
			amount: "5000",
			kind: "MOVE",
		});
		// As booked the SET takes 5,000,000 out: without M1 Dining sits at -9,450,000 and M3 is over it.
		expect(await discard([m1, set, m3], ID(1))).toEqual({
			kind: "dependent",
			entries: [ID(3)],
		});
	});

	it("next month: the take back cap needs what was assigned there", async () => {
		const nextAssign = queued(ID(1), {
			month: NEXT,
			toEnvelopeId: "dining",
			amount: "10000",
		});
		const takeBack = queued(ID(2), {
			month: NEXT,
			fromEnvelopeId: "dining",
			toEnvelopeId: null,
			amount: "10000",
			kind: "UNASSIGN",
		});
		// Without the assign next month nothing was assigned there to give back.
		expect(await discard([nextAssign, takeBack], ID(1), {})).toEqual({
			kind: "dependent",
			entries: [ID(2)],
		});
		expect(await discard([nextAssign, takeBack], ID(2))).toEqual({
			kind: "ok",
		});
	});

	it("a sent entry is the server's to undo, an unknown one is unknown, one that booked nothing has nothing to depend on it", async () => {
		const sent = { ...m1, ack: { version: null, pull: 1 } };
		expect(await discard([sent, m2], ID(1))).toEqual({ kind: "sent" });
		expect(await discard([m1], "nope")).toEqual({ kind: "unknown" });
		const unbooked = entry("u", { unbooked: "no_rate" });
		expect(await discard([unbooked, m2], "u")).toEqual({ kind: "ok" });
	});

	it("a parked later entry is not counted (it is not in the overlay)", async () => {
		const parked = { ...m2, parked: true };
		expect(await discard([m1, parked], ID(1))).toEqual({ kind: "ok" });
	});

	// M2 was booked while Dining held 5,550,000; the expense behind it spent 1,000,000 afterwards.
	// Run in queue order M2 still fits, so an unrelated discard is not refused for it.
	it("keeps each queued expense at its place in the queue", async () => {
		const m0 = queued(ID(10), { toEnvelopeId: "rent", amount: "1000" });
		const e1 = entry("e1", {
			entity: "expenses",
			changes: [
				{
					table: "expenses",
					id: "e1",
					before: null,
					after: queuedExpenseRow(),
				},
			],
		});
		expect(await discard([m0, m1, m2, e1], ID(10))).toEqual({ kind: "ok" });
		// M1's money is what M2 moves: still refused.
		expect(await discard([m0, m1, m2, e1], ID(1))).toEqual({
			kind: "dependent",
			entries: [ID(2)],
		});
	});

	it("is refused for the later entries when the budget cannot be read", async () => {
		const rows = movementWorld();
		rows.budgetSnapshot = [];
		const out = await discardMovement(
			new MemoryStore({ rows }),
			[m1, m2],
			1,
			ID(1),
			WHO,
		);
		expect(out).toEqual({ kind: "dependent", entries: [ID(2)] });
	});
});

function queuedExpenseRow() {
	const row = movementWorld().expenses[1];
	if (!row) throw new Error("world has no expenses");
	const { title: _t, description: _d, location: _l, ...bare } = row;
	return {
		...bare,
		id: "e1",
		amount: "10000",
		homeAmount: "10000",
		date: new Date("2026-11-12T15:00:00Z"),
	} as never;
}

void THIS;
