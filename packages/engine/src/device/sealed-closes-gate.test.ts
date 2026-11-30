/**
 * A protected account's closes are the sealed set's `monthCloses`, and every
 * load of an operation takes them from the one pinned set: the movement gate's
 * "previous month closed", the book's rules and links (deviceMovementState),
 * and the engine entries. The store's table is read only without `monthCloses`. The movement world (movement-test-world.ts), started
 * last month, clock 2026-11-14T15:00Z: on the 14th the month is November, so
 * the gate needs October's close. Behavior of the engine entry: every
 * operation reads the source once, and a pull landing between two operations
 * shows in the second only.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { BOOK, closeKit, OCT, SEP } from "../book-close-test-world";
import { withCloseSource } from "../close-sealed";
import type { SealedFrozenSource } from "../frozen-sealed";
import { MemoryStore } from "../memory-store";
import type { MonthCloseRecord } from "../month-close-records";
import { deviceMovementState } from "../movement-snapshot";
import {
	LAST,
	movementRow,
	movementWorld,
	NOW,
	THIS,
	USER,
} from "../movement-test-world";
import { createDeviceEngine } from "./engine";
import type { EnvelopeOp } from "./envelope-book";
import { fakeDeviceApi } from "./fake-api";
import type { MovementOp } from "./movement-book";
import { movementGate } from "./movement-gate";
import type { PendingSource } from "./pending";

let kit: Awaited<ReturnType<typeof closeKit>>;
beforeAll(async () => {
	kit = await closeKit();
});

const OPEN = { feature: true, engineReady: true };
/** A close of `month` as the engine's own close would make it (the gate reads its month; the book reads its rules). */
const close = (
	month: number,
	rules: Record<
		string,
		{ rule: "CARRY" | "RETURN" | "SWEEP"; sweepToId?: string }
	> = {},
): MonthCloseRecord => ({
	month,
	closedAt: "2026-11-05T15:00:00.000Z",
	revision: 1,
	summary: {
		month,
		currency: "ARS",
		moneyIn: 0,
		assigned: 0,
		overspent: 0,
		returned: 0,
		held: [],
		envelopes: ["rent", "dining", "spending"].map((id) => ({
			id,
			carryIn: 0,
			assigned: 0,
			activity: 0,
			left: 0,
			rule: rules[id]?.rule ?? ("CARRY" as const),
			sweepToId: rules[id]?.sweepToId ?? null,
			carried: 0,
			returned: 0,
			swept: 0,
			overspent: 0,
		})),
	},
	checkpoint: null,
	recalc: null,
	lateEntries: 0,
	marksThrough: null,
});
/** A loaded sealed set holding these closes, as the host's source gives it. */
const rawHeld = (...months: number[]) =>
	kit.source({ closes: kit.closesAt(months.map((m) => close(m))) });
/** The same as a protected account's pinned source (the engine applies this itself). */
const held = (...months: number[]) =>
	withCloseSource(rawHeld(...months), "sealed") as SealedFrozenSource;
const why = async (
	rows: ReturnType<typeof movementWorld>,
	sealed?: SealedFrozenSource,
) => {
	const gate = await movementGate(
		new MemoryStore({ rows }),
		{ userId: USER, now: NOW, sealed },
		OPEN,
	);
	return gate.open ? "open" : gate.why;
};
const lastMonth = (tableClosed: boolean) =>
	movementWorld({ startedLastMonth: true, closed: tableClosed });

describe("the movement gate's previous month close", () => {
	it("with no sealed closes, reads the store's table as it did", async () => {
		expect(await why(lastMonth(true))).toBe("open");
		expect(await why(lastMonth(false))).toBe("month_not_closed");
		// A sealed set that carries no closes (frozen values only) leaves the table in force.
		const { monthCloses: _none, ...plain } = kit.setOf();
		expect(await why(lastMonth(true), () => plain)).toBe("open");
		expect(await why(lastMonth(true), () => undefined)).toBe("open");
	});

	it("an unprotected account ignores the closes a set carries and reads the table", async () => {
		const strayCloses = withCloseSource(rawHeld(OCT), "table");
		expect(await why(lastMonth(false), strayCloses)).toBe("month_not_closed");
		expect(await why(lastMonth(true), strayCloses)).toBe("open");
	});

	it("a protected account whose set has not loaded never falls back to the table: the gate stays shut", async () => {
		const { monthCloses: _none, ...plain } = kit.setOf();
		// The table holds a stale close synced before turn-on: it must not open the gate.
		for (const notReady of [
			withCloseSource(undefined, "sealed"),
			withCloseSource(() => undefined, "sealed"),
			withCloseSource(() => plain, "sealed"),
		])
			expect(await why(lastMonth(true), notReady)).toBe("budget_unreadable");
	});

	it("with sealed closes, October's sealed close opens it, whatever the table holds", async () => {
		expect(await why(lastMonth(false), held(OCT))).toBe("open");
		expect(await why(lastMonth(true), held(OCT))).toBe("open");
	});

	it("with sealed closes, the table's close does not open it, and a set holding none is not closed", async () => {
		expect(await why(lastMonth(true), held())).toBe("month_not_closed");
	});

	it("needs the previous month's close, not any close", async () => {
		expect(await why(lastMonth(false), held(SEP))).toBe("month_not_closed");
		expect(await why(lastMonth(false), held(SEP, OCT))).toBe("open");
	});

	it("a sealed close that does not bind to its id does not open it", async () => {
		const bad = (recordId: string, opened = kit.openedClose(close(OCT))) =>
			kit.source({ closes: [{ recordId, opened }] });
		// October's payload under September's id: a gap the book is not read across.
		expect(await why(lastMonth(false), bad(kit.closeIdOf(BOOK, SEP)))).not.toBe(
			"open",
		);
		// Another book's close.
		expect(
			await why(
				lastMonth(false),
				bad(kit.closeIdOf("other", OCT), kit.openedClose(close(OCT), "other")),
			),
		).toBe("month_not_closed");
	});

	it("a close in the vault that did not open keeps the gate shut, whatever else it holds", async () => {
		const gaps = kit.source({
			closes: kit.closesAt([close(SEP)]),
			present: [kit.closeIdOf(BOOK, OCT)],
		});
		expect(await why(lastMonth(true), gaps)).toBe("budget_unreadable");
		// Refused on its own terms: a newer app's schema version under October's id.
		const newer = kit.openedClose(close(OCT));
		const refused = kit.source({
			closes: [
				{
					recordId: kit.closeIdOf(BOOK, OCT),
					opened: { ...newer, schemaVersion: 2 },
				},
			],
		});
		expect(await why(lastMonth(true), refused)).toBe("budget_unreadable");
	});

	it("reads the set once, so the book and the answer come from the same one", async () => {
		let reads = 0;
		const set = held(OCT)();
		const counting: SealedFrozenSource = () => {
			reads += 1;
			return set;
		};
		expect(await why(lastMonth(false), counting)).toBe("open");
		expect(reads).toBe(1);
	});

	it("a book that began this month needs no close", async () => {
		expect(await why(movementWorld({ startedLastMonth: false }), held())).toBe(
			"open",
		);
	});
});

// One operation reads one source: the book's rules come from the same sealed
// closes as the gate's answer. October assigns ARS 100,000.00 (10,000,000) to
// Dining and spends nothing in it; November spends 4,450,000 in Dining (the
// movement world). Left at the end of October is 10,000,000. Under CARRY it
// carries into November: Dining 10,000,000 - 4,450,000 = 5,550,000, Spending 0.
// Under SWEEP into Spending it does not: Dining -4,450,000, Spending 10,000,000.
describe("the book's rules come from the sealed closes", () => {
	const octAssign = movementRow("oct-assign", {
		month: LAST,
		toEnvelopeId: "dining",
		amount: "100000",
	});
	const world = (tableClosed: boolean) => {
		const rows = movementWorld({
			startedLastMonth: true,
			closed: tableClosed,
			movements: [octAssign],
		});
		return rows;
	};
	const left = async (
		rows: ReturnType<typeof movementWorld>,
		sealed?: SealedFrozenSource,
	) => {
		const state = await deviceMovementState(
			new MemoryStore({ rows }),
			USER,
			NOW,
			sealed,
		);
		if (!state) throw new Error("no book");
		return {
			dining: state.snapshot.left("dining", THIS),
			spending: state.snapshot.left("spending", THIS),
		};
	};
	const swept = () =>
		kit.source({
			closes: kit.closesAt([
				close(OCT, { dining: { rule: "SWEEP", sweepToId: "spending" } }),
			]),
		});

	it("with the table empty, a sealed SWEEP is the rule", async () => {
		expect(await left(world(false), swept())).toEqual({
			dining: -4_450_000,
			spending: 10_000_000,
		});
		// No sealed closes: today's rule, CARRY.
		expect(await left(world(false))).toEqual({
			dining: 5_550_000,
			spending: 0,
		});
	});

	it("with the table holding a CARRY close, the sealed SWEEP still wins and the table is not read", async () => {
		expect(await left(world(true), swept())).toEqual({
			dining: -4_450_000,
			spending: 10_000_000,
		});
		// A sealed set that holds no close ignores the table's too: back to today's rule.
		expect(await left(world(true), kit.source())).toEqual({
			dining: 5_550_000,
			spending: 0,
		});
	});

	it("the gate's booking state is built over the sealed SWEEP", async () => {
		const gate = await movementGate(
			new MemoryStore({ rows: world(false) }),
			{ userId: USER, now: NOW, sealed: swept() },
			OPEN,
		);
		if (!gate.open) throw new Error(gate.why);
		expect(gate.state.snapshot.left("dining", THIS)).toBe(-4_450_000);
		expect(gate.state.snapshot.left("spending", THIS)).toBe(10_000_000);
	});

	it("a protected account whose set has not loaded is unreadable, though the table holds a close", async () => {
		await expect(
			left(world(true), withCloseSource(undefined, "sealed")),
		).rejects.toMatchObject({ name: "BudgetUnreadable" });
	});

	it("a gap in the sealed closes makes the state unreadable instead of loading across it", async () => {
		const gaps = kit.source({ present: [kit.closeIdOf(BOOK, OCT)] });
		await expect(left(world(false), gaps)).rejects.toMatchObject({
			name: "BudgetUnreadable",
		});
	});
});

// The engine entry: the sealed set is an option, pinned once per operation.
const noPersistence = {
	commit: () => undefined,
	beginPull: () => undefined,
	finishPull: () => undefined,
	abandonPull: () => undefined,
	close: () => undefined,
};
const pendingOf = (): PendingSource => ({
	entries: () => [],
	retire: () => undefined,
	takeLeft: () => [],
});
const engineOver = (
	rows: ReturnType<typeof movementWorld>,
	sealed?: SealedFrozenSource,
	closeSource?: "table" | "sealed",
) =>
	createDeviceEngine(fakeDeviceApi().api, USER, () => NOW.getTime(), {
		storage: async () => ({
			loaded: { rows, cursors: {}, complete: true },
			persistence: noPersistence,
			dispose: async () => undefined,
		}),
		pending: pendingOf(),
		sealed,
		closeSource,
		warn: vi.fn(),
	});
const ID = (n: number) =>
	`00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const assign = (n: number): MovementOp => ({
	kind: "assign",
	body: {
		batchId: ID(1000 + n),
		month: THIS,
		mode: "add",
		items: [{ id: ID(n), envelopeId: "dining", amount: "1.00" }],
	},
});

describe("the device engine's sealed closes", () => {
	it("books a movement when the sealed close is there, and leaves it online when only the table has it", async () => {
		const sealed = await engineOver(
			lastMonth(false),
			rawHeld(OCT),
			"sealed",
		).bookMovement(assign(1), { budgetMoves: true });
		expect(sealed.kind).toBe("booked");
		const tableOnly = await engineOver(
			lastMonth(true),
			rawHeld(),
			"sealed",
		).bookMovement(assign(2), { budgetMoves: true });
		expect(tableOnly).toEqual({ kind: "online", why: "month_not_closed" });
		// No sealed set: the table, as before.
		expect(
			(
				await engineOver(lastMonth(true)).bookMovement(assign(3), {
					budgetMoves: true,
				})
			).kind,
		).toBe("booked");
	});

	it("a protected engine with stale table closes and no set yet stays shut, and an unprotected one is unchanged", async () => {
		const stale = lastMonth(true);
		// Protected: the vault has not opened, so there is no set. The table's close is stale and unused.
		for (const sealed of [undefined, () => undefined]) {
			const answer = await engineOver(stale, sealed, "sealed").bookMovement(
				assign(6),
				{ budgetMoves: true },
			);
			expect(answer).toEqual({ kind: "online", why: "budget_unreadable" });
		}
		// Unprotected: the table's close opens it, with or without a set, and a stray
		// monthCloses in the set changes nothing.
		for (const sealed of [undefined, () => undefined, rawHeld(), rawHeld(OCT)])
			expect(
				(
					await engineOver(stale, sealed).bookMovement(assign(7), {
						budgetMoves: true,
					})
				).kind,
			).toBe("booked");
		expect(
			await engineOver(lastMonth(false), rawHeld(OCT)).bookMovement(assign(8), {
				budgetMoves: true,
			}),
		).toEqual({ kind: "online", why: "month_not_closed" });
	});

	it("reads the set once per operation (book and gate alike), and the next operation sees the newer records", async () => {
		const sets = [rawHeld()(), rawHeld(OCT)()];
		let reads = 0;
		const source: SealedFrozenSource = () => {
			reads += 1;
			return sets[Math.min(reads - 1, sets.length - 1)];
		};
		const engine = engineOver(lastMonth(false), source, "sealed");
		expect(
			(await engine.bookMovement(assign(4), { budgetMoves: true })).kind,
		).toBe("online");
		expect(reads).toBe(1);
		expect(
			(await engine.bookMovement(assign(5), { budgetMoves: true })).kind,
		).toBe("booked");
		expect(reads).toBe(2);
	});

	it("an envelope target answers by the same set", async () => {
		const target: EnvelopeOp = {
			kind: "setTarget",
			body: {
				id: ID(1),
				envelopeId: "rent",
				kind: "MONTHLY",
				target: {
					kind: "MONTHLY",
					amount: "600.00",
					mode: "REFILL",
					cadence: "MONTH",
				},
			},
		};
		const answer = (s: SealedFrozenSource) =>
			engineOver(lastMonth(true), s, "sealed").bookEnvelopeEdit(target, {
				envelopeEdits: true,
			});
		// The table holds the close, the sealed set does not: online.
		expect(await answer(rawHeld())).toEqual({
			kind: "online",
			why: "month_not_closed",
		});
		expect((await answer(rawHeld(OCT))).kind).toBe("booked");
	});
});
