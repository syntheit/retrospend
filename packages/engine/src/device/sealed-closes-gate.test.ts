/**
 * The movement gate and the device engine read the previous month's close from
 * the sealed records when a source is given (a protected account), and from the
 * store's table otherwise. The movement world (movement-test-world.ts), started
 * last month, clock 2026-11-14T15:00Z: on the 14th the month is November, so
 * the gate needs October's close. Behavior of the engine entry: every
 * operation reads the source once, and a pull landing between two operations
 * shows in the second only.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { BOOK, closeKit, OCT, SEP } from "../book-close-test-world";
import type { SealedCloseSource, SealedMonthCloses } from "../close-sealed";
import { MemoryStore } from "../memory-store";
import type { MonthCloseRecord } from "../month-close-records";
import { movementWorld, NOW, THIS, USER } from "../movement-test-world";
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
/** A close of `month` as the engine's own close would make it (the gate reads its month only). */
const close = (month: number): MonthCloseRecord => ({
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
			rule: "CARRY" as const,
			sweepToId: null,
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
const held = (...months: number[]): SealedMonthCloses =>
	kit.sealedOf({ closes: kit.closesAt(months.map(close)) });
const why = async (
	rows: ReturnType<typeof movementWorld>,
	sealedCloses?: SealedCloseSource,
) => {
	const gate = await movementGate(
		new MemoryStore({ rows }),
		{ userId: USER, now: NOW, sealedCloses },
		OPEN,
	);
	return gate.open ? "open" : gate.why;
};
const lastMonth = (tableClosed: boolean) =>
	movementWorld({ startedLastMonth: true, closed: tableClosed });

describe("the movement gate's previous month close", () => {
	it("with no source, reads the store's table as it did", async () => {
		expect(await why(lastMonth(true))).toBe("open");
		expect(await why(lastMonth(false))).toBe("month_not_closed");
	});

	it("with a source, October's sealed close opens it, whatever the table holds", async () => {
		expect(await why(lastMonth(false), () => held(OCT))).toBe("open");
		expect(await why(lastMonth(true), () => held(OCT))).toBe("open");
	});

	it("with a source, the table's close does not open it", async () => {
		expect(await why(lastMonth(true), () => held())).toBe("month_not_closed");
		// A source that holds nothing, or nothing yet, is not closed: it never falls back to the table.
		expect(await why(lastMonth(true), () => undefined)).toBe(
			"month_not_closed",
		);
	});

	it("needs the previous month's close, not any close", async () => {
		expect(await why(lastMonth(false), () => held(SEP))).toBe(
			"month_not_closed",
		);
		expect(await why(lastMonth(false), () => held(SEP, OCT))).toBe("open");
	});

	it("a sealed close that does not bind to its id does not open it", async () => {
		const sealed = kit.sealedOf({
			closes: [
				{
					recordId: kit.closeIdOf(BOOK, SEP),
					opened: kit.openedClose(close(OCT)),
				},
			],
		});
		expect(await why(lastMonth(false), () => sealed)).toBe("month_not_closed");
		const otherBook = kit.sealedOf({
			closes: [
				{
					recordId: kit.closeIdOf("other", OCT),
					opened: kit.openedClose(close(OCT), "other"),
				},
			],
		});
		expect(await why(lastMonth(false), () => otherBook)).toBe(
			"month_not_closed",
		);
	});

	it("a book that began this month needs no close", async () => {
		expect(
			await why(movementWorld({ startedLastMonth: false }), () => held()),
		).toBe("open");
	});
});

// The engine entry: the source is an option, pinned once per operation.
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
	sealedCloses?: SealedCloseSource,
) =>
	createDeviceEngine(fakeDeviceApi().api, USER, () => NOW.getTime(), {
		storage: async () => ({
			loaded: { rows, cursors: {}, complete: true },
			persistence: noPersistence,
			dispose: async () => undefined,
		}),
		pending: pendingOf(),
		sealedCloses,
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

describe("the device engine's sealedCloses option", () => {
	it("books a movement when the sealed close is there, and leaves it online when only the table has it", async () => {
		const sealed = await engineOver(lastMonth(false), () =>
			held(OCT),
		).bookMovement(assign(1), { budgetMoves: true });
		expect(sealed.kind).toBe("booked");
		const tableOnly = await engineOver(lastMonth(true), () =>
			held(),
		).bookMovement(assign(2), { budgetMoves: true });
		expect(tableOnly).toEqual({ kind: "online", why: "month_not_closed" });
		// No option: the table, as before.
		expect(
			(
				await engineOver(lastMonth(true)).bookMovement(assign(3), {
					budgetMoves: true,
				})
			).kind,
		).toBe("booked");
	});

	it("reads it once per operation, and the next operation sees the newer records", async () => {
		const reads: string[] = [];
		const sets = [held(), held(OCT)];
		const source: SealedCloseSource = () => {
			reads.push("read");
			return sets[Math.min(reads.length - 1, sets.length - 1)];
		};
		const engine = engineOver(lastMonth(false), source);
		expect(
			(await engine.bookMovement(assign(4), { budgetMoves: true })).kind,
		).toBe("online");
		expect(reads).toHaveLength(1);
		expect(
			(await engine.bookMovement(assign(5), { budgetMoves: true })).kind,
		).toBe("booked");
		expect(reads).toHaveLength(2);
	});

	it("an envelope target answers by the same source", async () => {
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
		const answer = (s: SealedCloseSource) =>
			engineOver(lastMonth(true), s).bookEnvelopeEdit(target, {
				envelopeEdits: true,
			});
		// The table holds the close, the sealed source does not: online.
		expect(await answer(() => held())).toEqual({
			kind: "online",
			why: "month_not_closed",
		});
		expect((await answer(() => held(OCT))).kind).toBe("booked");
	});
});
