/**
 * The gate and the typed answer of a device movement (movement-gate.ts,
 * movement-book.ts), over the movement world (movement-test-world.ts: ARS,
 * To assign 100_000_000, Dining Left -4_450_000, in minor units, clock
 * 2026-11-14T15:00Z, month 202611).
 *
 *   a queued expense of ARS 20,000.00 in Dining   Dining Left -6_450_000
 *   assign +10_000_000 Dining on top of it        Dining -6_450_000 to 3_550_000
 *   a queued assign +10_000_000 Dining            Dining Left 5_550_000, so a
 *                                                 take back is capped at 5_550_000
 */
import { BUDGET_REASON_OF } from "@retrospend/api-contract/errors";
import { describe, expect, it, vi } from "vitest";
import { budgetStatus } from "../budget-gate";
import { withoutText } from "../expenses";
import { MemoryStore } from "../memory-store";
import {
	expenseRow,
	LAST,
	movementRow,
	movementWorld,
	NEXT,
	NOW,
	THIS,
	USER,
	type WorldOptions,
} from "../movement-test-world";
import type { TableRows } from "../port";
import { createDeviceEngine } from "./engine";
import { fakeDeviceApi } from "./fake-api";
import {
	answerMovement,
	type MovementAnswer,
	type MovementOp,
} from "./movement-book";
import { aheadOf, movementGate, waitingOn } from "./movement-gate";
import type { PendingEntry, PendingSource } from "./pending";

// Lets a test act while an answer is made; answers as the real one otherwise.
vi.mock("./movement-book", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./movement-book")>();
	return { ...actual, answerMovement: vi.fn(actual.answerMovement) };
});

const ID = (n: number) =>
	`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ars = (minor: number) => ({ minor, currency: "ARS" });
const WHO = { userId: USER, now: NOW };
const OPEN = { feature: true, engineReady: true };

const assignOp = (
	n: number,
	envelopeId: string,
	amount: string,
	month = THIS,
): MovementOp => ({
	kind: "assign",
	body: {
		batchId: ID(1000 + n),
		month,
		mode: "add",
		items: [{ id: ID(n), envelopeId, amount }],
	},
});

const entry = (
	clientId: string,
	o: Partial<PendingEntry> = {},
): PendingEntry => ({
	clientId,
	entity: "expenses",
	targetId: clientId,
	payload: {},
	bookedAt: NOW.getTime(),
	changes: [],
	changed: [],
	parked: false,
	...o,
});

/** An unsent expense the device booked: ARS 20,000.00 in Dining. */
const queuedExpense = (clientId = "q1", o: Partial<PendingEntry> = {}) => {
	const row = expenseRow(clientId, {
		currency: "ARS",
		amount: "20000",
		homeCurrency: "ARS",
		homeAmount: "20000",
		date: new Date("2026-11-12T15:00:00Z"),
	});
	return entry(clientId, {
		changes: [
			{
				table: "expenses",
				id: clientId,
				before: null,
				after: withoutText(row),
			},
		],
		...o,
	});
};

/** An unsent movement the device booked. */
const queuedMovement = (
	clientId: string,
	row: Partial<TableRows["budgetMovements"]>,
	o: Partial<PendingEntry> = {},
) =>
	entry(clientId, {
		entity: "budgetMovements",
		changes: [
			{
				table: "budgetMovements",
				id: clientId,
				before: null,
				after: movementRow(clientId, row),
			},
		],
		...o,
	});

const answer = (
	op: MovementOp,
	o: {
		world?: WorldOptions;
		entries?: PendingEntry[];
		feature?: boolean;
		engineReady?: boolean;
	} = {},
): Promise<MovementAnswer> =>
	answerMovement(
		{
			store: new MemoryStore({ rows: movementWorld(o.world) }),
			entries: o.entries ?? [],
			settledPull: 1,
			engineReady: o.engineReady ?? true,
			feature: o.feature ?? true,
			...WHO,
		},
		op,
	);

describe("the gate: each condition alone keeps a movement online", () => {
	const gate = (
		world: WorldOptions = {},
		on = OPEN,
		edit?: (rows: ReturnType<typeof movementWorld>) => void,
	) => {
		const rows = movementWorld(world);
		edit?.(rows);
		return movementGate(new MemoryStore({ rows }), WHO, on);
	};
	const why = async (g: ReturnType<typeof gate>) => {
		const r = await g;
		return r.open ? "open" : r.why;
	};

	it("is open when every condition holds", async () => {
		expect(await why(gate())).toBe("open");
	});

	it("the feature flag off", async () => {
		expect(await why(gate({}, { ...OPEN, feature: false }))).toBe(
			"feature_off",
		);
	});

	it("an engine that does not hold a whole pull", async () => {
		expect(await why(gate({}, { ...OPEN, engineReady: false }))).toBe(
			"engine_not_ready",
		);
	});

	it("a budget the device cannot read in full: no block, no book", async () => {
		expect(
			await why(gate({}, OPEN, (rows) => (rows.budgetSnapshot = []))),
		).toBe("budget_not_ready");
		expect(await why(gate({}, OPEN, (rows) => (rows.budgetBooks = [])))).toBe(
			"budget_not_ready",
		);
	});

	it("a value the app does not know", async () => {
		expect(await why(gate({ style: "FROM_THE_FUTURE" }))).toBe(
			"budget_unreadable",
		);
	});

	it("a Limits book", async () => {
		expect(await why(gate({ style: "LIMITS" }))).toBe("limits");
	});

	it("a paused book", async () => {
		expect(await why(gate({ pausedAt: NOW }))).toBe("paused");
	});

	it("a month turn whose previous close has not arrived, unless the book began this month", async () => {
		expect(await why(gate({ startedLastMonth: true }))).toBe(
			"month_not_closed",
		);
		expect(await why(gate({ startedLastMonth: true, closed: true }))).toBe(
			"open",
		);
		// The book began this month: there is no previous month to close.
		expect(await why(gate({ startedLastMonth: false }))).toBe("open");
	});
});

describe("what waits ahead of a movement", () => {
	it("counts what the server has not accepted, except an account's own writes", () => {
		const entries = [
			entry("a", { entity: "accounts" }),
			entry("b"),
			entry("c", { ack: { version: null, pull: 1 } }),
			entry("d", { parked: true, entity: "transfers" }),
			entry("e", { entity: "some-new-entity" }),
		];
		expect(aheadOf(entries).map((e) => e.clientId)).toEqual(["b", "d", "e"]);
	});

	it("parked is blocked, an entry the device never booked is busy, booked ones queue", () => {
		expect(waitingOn([queuedExpense(), entry("p", { parked: true })])).toBe(
			"blocked",
		);
		expect(
			waitingOn([queuedExpense(), entry("n", { unbooked: "no_rate" })]),
		).toBe("busy");
		expect(waitingOn([entry("u")])).toBe("busy");
		expect(waitingOn([queuedExpense(), queuedExpense("q2")])).toBeNull();
		expect(waitingOn([])).toBeNull();
	});
});

describe("the typed answer", () => {
	it("books over the overlay: a queued expense and a queued movement count", async () => {
		const done = await answer(assignOp(1, "dining", "100000.00"), {
			entries: [queuedExpense()],
		});
		if (done.kind !== "booked") throw new Error(JSON.stringify(done));
		// The store alone says -4,450,000: the queued expense is in the answer.
		expect(done.result.envelopes).toEqual([
			{ id: "dining", before: ars(-6_450_000), after: ars(3_550_000) },
		]);
		expect(done.booked.changes.map((c) => c.table)).toEqual([
			"budgetMovements",
		]);
		expect(done.booked.bookedAt).toBe(NOW.getTime());
	});

	it("a cap reads the queued movements: the queued assign is what the take back may draw on", async () => {
		const queued = queuedMovement(ID(50), {
			toEnvelopeId: "dining",
			amount: "100000",
		});
		const back = await answer(assignOp(2, "dining", "-60000.00"), {
			entries: [queued],
		});
		// Left is 5,550,000 with the queued +10,000,000: 6,000,000 is over it.
		expect(back).toMatchObject({
			kind: "refused",
			reason: "budget_over_cap",
			code: "OVER_CAP",
			availableMinor: 5_550_000,
		});
		const fits = await answer(assignOp(3, "dining", "-55500.00"), {
			entries: [queued],
		});
		expect(fits.kind).toBe("booked");
		// Without the queued entry the same take back is capped at nothing.
		expect(await answer(assignOp(3, "dining", "-1.00"))).toMatchObject({
			kind: "refused",
			availableMinor: 0,
		});
	});

	it("a refusal carries the reason the wire sends, availableMinor only on a cap", async () => {
		const cases: [MovementOp, string, string][] = [
			[
				assignOp(1, "dining", "1.00", LAST),
				"MONTH_CLOSED",
				"budget_month_closed",
			],
			[assignOp(1, "dining", "1.00", 202701), "INVALID", "budget_invalid"],
			[assignOp(1, "ghost", "1.00"), "NOT_FOUND", "budget_not_found"],
			[assignOp(1, "dining", "-1.00"), "OVER_CAP", "budget_over_cap"],
		];
		for (const [op, code, reason] of cases) {
			const got = await answer(op);
			expect(got).toMatchObject({ kind: "refused", code, reason });
			expect(BUDGET_REASON_OF[code as keyof typeof BUDGET_REASON_OF]).toBe(
				reason,
			);
			expect("availableMinor" in got).toBe(code === "OVER_CAP");
		}
		// A reused id.
		const reused = await answer(assignOp(1, "dining", "5.00"), {
			world: {
				movements: [movementRow(ID(1), { batchId: ID(9999), amount: "1" })],
			},
		});
		expect(reused).toMatchObject({
			kind: "refused",
			code: "ID_REUSED",
			reason: "budget_id_reused",
		});
		// A body the v1 route's schema refuses.
		expect(await answer(assignOp(1, "dining", "abc"))).toMatchObject({
			kind: "refused",
			reason: "invalid_body",
			code: null,
		});
	});

	it("is online when the gate is shut and nothing waits ahead", async () => {
		expect(
			await answer(assignOp(1, "dining", "1.00"), { feature: false }),
		).toEqual({ kind: "online", why: "feature_off" });
		expect(
			await answer(assignOp(1, "dining", "1.00"), {
				world: { style: "LIMITS" },
			}),
		).toEqual({ kind: "online", why: "limits" });
		// An account's own write is not ahead of a movement.
		expect(
			await answer(assignOp(1, "dining", "1.00"), {
				feature: false,
				entries: [entry("a", { entity: "accounts" })],
			}),
		).toEqual({ kind: "online", why: "feature_off" });
		// A batch is the server's.
		expect(
			await answer({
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
		).toEqual({ kind: "online", why: "batch" });
	});

	it("is busy when a shut gate has any unsent write ahead, never online ahead of it", async () => {
		expect(
			await answer(assignOp(1, "dining", "1.00"), {
				world: { style: "LIMITS" },
				entries: [queuedExpense()],
			}),
		).toEqual({ kind: "busy" });
		expect(
			await answer(assignOp(1, "dining", "1.00"), {
				world: { startedLastMonth: true },
				entries: [queuedExpense()],
			}),
		).toEqual({ kind: "busy" });
		// A batch with a write ahead waits too.
		expect(
			await answer(
				{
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
				},
				{ entries: [queuedExpense()] },
			),
		).toEqual({ kind: "busy" });
	});

	it("is busy for an unbooked write ahead (no rate) even when the gate is open, and clears when it is sent", async () => {
		const unbooked = entry("n", { unbooked: "no_rate" });
		expect(
			await answer(assignOp(1, "dining", "1.00"), { entries: [unbooked] }),
		).toEqual({ kind: "busy" });
		// Sent: acked entries are not ahead.
		expect(
			(
				await answer(assignOp(1, "dining", "1.00"), {
					entries: [{ ...unbooked, ack: { version: null, pull: 1 } }],
				})
			).kind,
		).toBe("booked");
	});

	it("is blocked by a parked write ahead, whatever the gate says, and unblocks when it is discarded", async () => {
		const parked = queuedExpense("p", { parked: true });
		expect(
			await answer(assignOp(1, "dining", "1.00"), { entries: [parked] }),
		).toEqual({ kind: "blocked" });
		expect(
			await answer(assignOp(1, "dining", "1.00"), {
				world: { style: "LIMITS" },
				entries: [parked, queuedExpense("q")],
			}),
		).toEqual({ kind: "blocked" });
		// Discarded: the entry is gone from the list.
		expect((await answer(assignOp(1, "dining", "1.00"))).kind).toBe("booked");
	});
});

describe("the engine's typed answer", () => {
	const noPersistence = {
		commit: () => undefined,
		beginPull: () => undefined,
		finishPull: () => undefined,
		abandonPull: () => undefined,
		close: () => undefined,
	};
	const pendingOf = (entries: PendingEntry[]): PendingSource => ({
		entries: () => entries,
		retire: () => undefined,
		takeLeft: () => [],
	});
	function engineOver(
		rows: ReturnType<typeof movementWorld>,
		o: { complete: boolean; entries?: PendingEntry[] },
	) {
		return createDeviceEngine(fakeDeviceApi().api, USER, () => NOW.getTime(), {
			storage: async () => ({
				loaded: { rows, cursors: {}, complete: o.complete },
				persistence: noPersistence,
				dispose: async () => undefined,
			}),
			pending: pendingOf(o.entries ?? []),
			warn: vi.fn(),
		});
	}
	const op = assignOp(1, "dining", "100000.00");

	// After a phone schema upgrade the snapshot is kept while the movements are pulled again.
	// No reset flag is set, so the budget alone reads ready: only the engine's status tells.
	it("is online while the engine holds no whole pull, though the budget snapshot reads ready", async () => {
		const rows = movementWorld();
		expect(budgetStatus(new MemoryStore({ rows }))).toBe("ready");
		const upgrading = engineOver(rows, { complete: false });
		expect(upgrading.status).not.toBe("ready");
		expect(await upgrading.bookMovement(op, { budgetMoves: true })).toEqual({
			kind: "online",
			why: "engine_not_ready",
		});
		// With writes ahead it waits behind them instead.
		const waiting = engineOver(rows, {
			complete: false,
			entries: [queuedExpense()],
		});
		expect(await waiting.bookMovement(op, { budgetMoves: true })).toEqual({
			kind: "busy",
		});
		const whole = engineOver(movementWorld(), { complete: true });
		const booked = await whole.bookMovement(op, { budgetMoves: true });
		expect(booked.kind).toBe("booked");
		// The feature flag is part of the answer.
		expect(await whole.bookMovement(op, { budgetMoves: false })).toEqual({
			kind: "online",
			why: "feature_off",
		});
	});

	it("books over the phone's pending writes and stores nothing", async () => {
		const engine = engineOver(movementWorld(), {
			complete: true,
			entries: [queuedExpense()],
		});
		const done = await engine.bookMovement(op, { budgetMoves: true });
		if (done.kind !== "booked") throw new Error(JSON.stringify(done));
		expect(done.result.envelopes[0]?.before).toEqual(ars(-6_450_000));
		const again = await engine.bookMovement(op, { budgetMoves: true });
		expect(again).toEqual(done);
	});

	it("blocked and busy as the phone's list says", async () => {
		const parked = engineOver(movementWorld(), {
			complete: true,
			entries: [queuedExpense("p", { parked: true })],
		});
		expect(await parked.bookMovement(op, { budgetMoves: true })).toEqual({
			kind: "blocked",
		});
		const unsent = engineOver(movementWorld({ style: "LIMITS" }), {
			complete: true,
			entries: [queuedExpense()],
		});
		expect(await unsent.bookMovement(op, { budgetMoves: true })).toEqual({
			kind: "busy",
		});
		const none = engineOver(movementWorld({ style: "LIMITS" }), {
			complete: true,
		});
		expect(await none.bookMovement(op, { budgetMoves: true })).toEqual({
			kind: "online",
			why: "limits",
		});
	});
});

describe("booking in place of an unsent entry", () => {
	const parked = queuedMovement(
		ID(50),
		{ toEnvelopeId: "dining", amount: "100000", batchId: ID(1050) },
		{ parked: true },
	);
	const pendingOf = (entries: PendingEntry[]): PendingSource => ({
		entries: () => entries,
		retire: () => undefined,
		takeLeft: () => [],
	});
	const engineWith = (entries: PendingEntry[]) =>
		createDeviceEngine(fakeDeviceApi().api, USER, () => NOW.getTime(), {
			storage: async () => ({
				loaded: { rows: movementWorld(), cursors: {}, complete: true },
				persistence: {
					commit: () => undefined,
					beginPull: () => undefined,
					finishPull: () => undefined,
					abandonPull: () => undefined,
					close: () => undefined,
				},
				dispose: async () => undefined,
			}),
			pending: pendingOf(entries),
			warn: vi.fn(),
		});
	const op = assignOp(1, "dining", "1.00");

	it("a parked movement ahead blocks it; left out, it books over the rest and does not count the entry's rows", async () => {
		const engine = engineWith([parked]);
		expect(await engine.bookMovement(op, { budgetMoves: true })).toEqual({
			kind: "blocked",
		});
		const replaced = await engine.bookMovement(op, {
			budgetMoves: true,
			replacing: [ID(50)],
		});
		if (replaced.kind !== "booked") throw new Error(JSON.stringify(replaced));
		// Dining holds its own -4_450_000: the parked assign of 10_000_000 is not counted.
		expect(replaced.result.envelopes[0]?.before).toEqual(ars(-4_450_000));
	});

	it("two parked movements lock each other unless both are named", async () => {
		const sibling = queuedMovement(
			ID(51),
			{ toEnvelopeId: "dining", amount: "50000", batchId: ID(1051) },
			{ parked: true },
		);
		const engine = engineWith([parked, sibling]);
		expect(
			await engine.bookMovement(op, { budgetMoves: true, replacing: [ID(50)] }),
		).toEqual({ kind: "blocked" });
		const both = await engine.bookMovement(op, {
			budgetMoves: true,
			replacing: [ID(50), ID(51)],
		});
		if (both.kind !== "booked") throw new Error(JSON.stringify(both));
		// Neither parked assign counts: Dining holds its own -4_450_000.
		expect(both.result.envelopes[0]?.before).toEqual(ars(-4_450_000));
	});

	it("only the entry it names is left out: another parked write still blocks", async () => {
		const engine = engineWith([parked, queuedExpense("p", { parked: true })]);
		expect(
			await engine.bookMovement(op, { budgetMoves: true, replacing: [ID(50)] }),
		).toEqual({ kind: "blocked" });
	});
});

describe("a queued movement is replayed by the overlay", () => {
	it("while its row is not in the store; a pull that brought the row leaves it out", async () => {
		const queued = queuedMovement(ID(50), {
			toEnvelopeId: "dining",
			amount: "100000",
			batchId: ID(1050),
		});
		const next = (entries: PendingEntry[], world: WorldOptions = {}) =>
			answer(assignOp(2, "dining", "1.00", NEXT), { entries, world });
		const first = await next([queued]);
		if (first.kind !== "booked") throw new Error(JSON.stringify(first));
		// Next month's Left carries this month's 5,550,000.
		expect(first.result.envelopes[0]?.before).toEqual(ars(5_550_000));
		// The server's row is in the store (a pull brought it): not counted twice.
		const pulled = await next([queued], {
			movements: [
				movementRow(ID(50), {
					toEnvelopeId: "dining",
					amount: "100000",
					batchId: ID(1050),
				}),
			],
		});
		if (pulled.kind !== "booked") throw new Error(JSON.stringify(pulled));
		expect(pulled.result.envelopes[0]?.before).toEqual(ars(5_550_000));
	});
});

// A queued SET replays to the Assigned it was asked to reach, over the book as it
// stands, as the server computes its delta at send. Hand-derived (minor units):
//   Rent SET to 50_000_000 booked when Rent held nothing: stored delta +50_000_000.
//   A pull then brings a web ASSIGN +20_000_000: the server's delta is +30_000_000,
//   Rent's Left 50_000_000, so a MOVE of 65_000_000 out of it is over the cap
//   (as stored, Left would read 70_000_000 and let it through).
describe("a queued SET is replayed to its target", () => {
	const setEntry = (
		target: number,
		row: Partial<TableRows["budgetMovements"]>,
	) =>
		queuedMovement(
			ID(60),
			{ kind: "SET", batchId: ID(1060), ...row },
			{
				changes: [
					{
						table: "budgetMovements",
						id: ID(60),
						before: null,
						after: movementRow(ID(60), {
							kind: "SET",
							batchId: ID(1060),
							...row,
						}),
						target,
					},
				],
			},
		);
	const moveOut = (amount: string): MovementOp => ({
		kind: "move",
		body: {
			id: ID(70),
			month: THIS,
			from: "rent",
			to: "spending",
			amount,
			kind: "MOVE",
		},
	});

	it("refuses what the server refuses once the pull raised Assigned", async () => {
		const stored = setEntry(50_000_000, {
			fromEnvelopeId: null,
			toEnvelopeId: "rent",
			amount: "500000",
		});
		const web = movementRow(ID(61), {
			toEnvelopeId: "rent",
			amount: "200000",
			batchId: ID(1061),
		});
		const refused = await answer(moveOut("650000.00"), {
			world: { movements: [web] },
			entries: [stored],
		});
		expect(refused).toMatchObject({
			kind: "refused",
			code: "OVER_CAP",
			availableMinor: 50_000_000,
		});
		// 500,000.00 is what the SET reaches: that much can go.
		const fits = await answer(moveOut("500000.00"), {
			world: { movements: [web] },
			entries: [stored],
		});
		if (fits.kind !== "booked") throw new Error(JSON.stringify(fits));
		expect(fits.result.envelopes[0]).toEqual({
			id: "rent",
			before: ars(50_000_000),
			after: ars(0),
		});
	});

	it("accepts what the server accepts once the pull lowered Assigned", async () => {
		// Booked when Rent held 100_000_000: delta -50_000_000 (from Rent). A web take back of
		// 60_000_000 since leaves 40_000_000, so the server's delta is +10_000_000, Left 50_000_000.
		const stored = setEntry(50_000_000, {
			fromEnvelopeId: "rent",
			toEnvelopeId: null,
			amount: "500000",
		});
		const world = {
			movements: [
				movementRow(ID(61), {
					toEnvelopeId: "rent",
					amount: "1000000",
					batchId: ID(1061),
				}),
				movementRow(ID(62), {
					fromEnvelopeId: "rent",
					toEnvelopeId: null,
					amount: "600000",
					kind: "UNASSIGN",
					batchId: ID(1062),
				}),
			],
		};
		const fits = await answer(moveOut("300000.00"), {
			world,
			entries: [stored],
		});
		// As stored, Left would read -10_000_000 and cap this at nothing.
		if (fits.kind !== "booked") throw new Error(JSON.stringify(fits));
		expect(fits.result.envelopes[0]).toEqual({
			id: "rent",
			before: ars(50_000_000),
			after: ars(20_000_000),
		});
	});

	it("a SET that has nothing left to do (the pull reached the target) writes no row", async () => {
		const stored = setEntry(20_000_000, {
			fromEnvelopeId: null,
			toEnvelopeId: "rent",
			amount: "200000",
		});
		const web = movementRow(ID(61), {
			toEnvelopeId: "rent",
			amount: "200000",
			batchId: ID(1061),
		});
		const done = await answer(moveOut("1.00"), {
			world: { movements: [web] },
			entries: [stored],
		});
		if (done.kind !== "booked") throw new Error(JSON.stringify(done));
		// Left is the pulled 20_000_000, not 40_000_000.
		expect(done.result.envelopes[0]?.before).toEqual(ars(20_000_000));
	});
});

describe("a write with nothing to write is never queued", () => {
	it("a SET to the Assigned the envelope has answers unchanged, with no rows", async () => {
		const done = await answer({
			kind: "assign",
			body: {
				batchId: ID(1080),
				month: THIS,
				mode: "set",
				items: [{ id: ID(80), envelopeId: "dining", amount: "0.00" }],
			},
		});
		expect(done).toMatchObject({ kind: "unchanged" });
		if (done.kind !== "unchanged") return;
		expect(done.result.movements).toEqual([]);
		expect(done.result.envelopes).toEqual([]);
	});

	it("a retry of rows already stored answers unchanged", async () => {
		const op = assignOp(1, "dining", "1.00");
		const again = await answer(op, {
			world: {
				movements: [
					movementRow(ID(1), {
						toEnvelopeId: "dining",
						amount: "1",
						batchId: ID(1001),
					}),
				],
			},
		});
		expect(again.kind).toBe("unchanged");
	});
});

describe("the engine falls back when it cannot answer", () => {
	const op = assignOp(1, "dining", "100000.00");
	const noPersistence = {
		commit: () => undefined,
		beginPull: () => undefined,
		finishPull: () => undefined,
		abandonPull: () => undefined,
		close: () => undefined,
	};
	const make = (entries: PendingEntry[]) =>
		createDeviceEngine(fakeDeviceApi().api, USER, () => NOW.getTime(), {
			storage: async () => ({
				loaded: { rows: movementWorld(), cursors: {}, complete: true },
				persistence: noPersistence,
				dispose: async () => undefined,
			}),
			pending: {
				entries: () => entries,
				retire: () => undefined,
				takeLeft: () => [],
			},
			warn: vi.fn(),
		});

	it("a pull that began during the answer throws it away: online with nothing ahead, busy or blocked behind writes", async () => {
		for (const [entries, want] of [
			[[], { kind: "online", why: "engine_not_ready" }],
			[[queuedExpense()], { kind: "busy" }],
			[[queuedExpense("p", { parked: true })], { kind: "blocked" }],
		] as const) {
			const engine = make([...entries]);
			const real =
				await vi.importActual<typeof import("./movement-book")>(
					"./movement-book",
				);
			// The answer is made, and a pull begins before it is returned.
			vi.mocked(answerMovement).mockImplementationOnce(async (deps, o) => {
				const done = await real.answerMovement(deps, o);
				await engine.pull();
				return done;
			});
			expect(await engine.bookMovement(op, { budgetMoves: true })).toEqual(
				want,
			);
		}
	});

	it("a fault in the booking is logged and answered as unanswered, never thrown", async () => {
		const engine = make([queuedExpense()]);
		vi.mocked(answerMovement).mockImplementationOnce(async () => {
			throw new Error("boom");
		});
		expect(await engine.bookMovement(op, { budgetMoves: true })).toEqual({
			kind: "busy",
		});
		const alone = make([]);
		vi.mocked(answerMovement).mockImplementationOnce(async () => {
			throw new Error("boom");
		});
		expect(await alone.bookMovement(op, { budgetMoves: true })).toEqual({
			kind: "online",
			why: "engine_not_ready",
		});
	});
});
