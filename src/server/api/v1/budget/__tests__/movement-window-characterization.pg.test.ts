/**
 * M7 PR0: the month window and replay of movement writes as they behave
 * today, over v1 and tRPC. Tests only.
 *
 * Window (movement-state.checkMonth, D22): a movement may touch the current
 * month and the next one. An earlier month is MONTH_CLOSED, a later one is
 * INVALID; both leave v1 as 400 bad_request today, told apart only by their
 * sentence. The current month is the budget month of "today" in the BOOK's
 * time zone, whatever zone the request or the profile names. Month keys are
 * the calendar month a budget month starts in, so with the month starting on
 * the 15th, Nov 14 is still 202610 (Oct 15 to Nov 14) and Nov 15 is 202611.
 *
 * Replay (movement.service replay, before checkMonth): the same ids with the
 * same content return what the first call wrote, read again, so Left before
 * and after are equal; the same id with other content is ID_REUSED.
 *
 * Hand-derived with the same world as movement-writes-characterization.
 */
import { addMonths } from "@retrospend/domain/envelope/calendar";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { adminDb } from "~/test/pg-harness";
import { mobileFrom } from "./fixtures";
import {
	ars,
	arsWorld,
	assignBody,
	figures,
	installRates,
	ledger,
	moveBody,
	NEXT,
	type Outcome,
	says,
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

const CLOSED = "that month has closed";
const TOO_FAR = "money can be planned for this month and the next only";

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

/** What each write answers for a month: "ok", or the sentence it was refused with. */
async function windowOf(w: World, wire: Wire, month: number) {
	const out = async (o: Outcome) => (o.ok ? "ok" : `${o.status} ${says(o)}`);
	return {
		assign: await out(
			await wire.assign(assignBody(w, [["Dining", 1_000]], { month })),
		),
		move: await out(
			await wire.move(moveBody(w, null, "Dining", 1_000, "COVER", month)),
		),
		cover: await out(
			await wire.cover({
				id: uuid(),
				month,
				envelopeId: w.ids.Dining as string,
				from: null,
				amountMinor: 1_000,
			}),
		),
	};
}
const ALLOWED = { assign: "ok", move: "ok", cover: "ok" };
const allRefused = (sentence: string) => ({
	assign: `400 ${sentence}`,
	move: `400 ${sentence}`,
	cover: `400 ${sentence}`,
});

describe.each(["v1", "trpc"] as const)("the month window over %s", (kind) => {
	let n = 0;
	const wireOf = (w: World, requestZone?: string): Wire => {
		if (kind === "trpc") return trpcWire(w, requestZone);
		const headers = mobileFrom(`198.51.100.${100 + (n++ % 45)}`);
		return v1Wire(w, async (id) => ({
			...(await headers(id)),
			...(requestZone ? { "x-timezone": requestZone } : {}),
		}));
	};

	it("current month 202611 (month starts on the 5th): last month closed, this and next allowed, the one after refused", async () => {
		const w = await arsWorld({ spend: false });
		const wire = wireOf(w);
		expect(await windowOf(w, wire, 202610)).toEqual(allRefused(CLOSED));
		expect(await windowOf(w, wire, THIS)).toEqual(ALLOWED);
		expect(await windowOf(w, wire, NEXT)).toEqual(ALLOWED);
		expect(await windowOf(w, wire, addMonths(NEXT, 1))).toEqual(
			allRefused(TOO_FAR),
		);
		expect(addMonths(NEXT, 1)).toBe(202701);
	});

	it("refusals run in the order month, envelope, cap", async () => {
		const w = await arsWorld();
		const wire = wireOf(w);
		const ghost = "00000000-0000-4000-8000-000000000000";
		// An unknown envelope in a closed month is the month's refusal.
		const closed = refused(
			await wire.move({
				...moveBody(w, "Dining", "Rent", 1, "MOVE", 202610),
				from: ghost,
			}),
		);
		expect(says(closed)).toBe(CLOSED);
		// In this month it is the envelope's.
		const unknown = refused(
			await wire.move({ ...moveBody(w, "Dining", "Rent", 1), from: ghost }),
		);
		expect(unknown.status).toBe(404);
		expect(says(unknown)).toBe("no such envelope");
		// A known one with nothing to give is the cap's.
		const cap = refused(await wire.move(moveBody(w, "Dining", "Rent", 1)));
		expect(says(cap)).toBe("that is more than the envelope holds");
		// And a closed month wins over the cap.
		expect(
			says(
				refused(
					await wire.move(moveBody(w, "Dining", "Rent", 1, "MOVE", 202610)),
				),
			),
		).toBe(CLOSED);
	});

	it("the month starting on the 15th: Nov 14 23:59:59 in Buenos Aires is still 202610, midnight turns it to 202611", async () => {
		const w = await arsWorld({
			startDay: 15,
			setupAt: new Date("2026-11-10T15:00:00Z"),
			clockAfter: new Date("2026-11-15T02:59:59Z"),
			spend: false,
		});
		const wire = wireOf(w);
		// Current 202610: 202609 closed, 202610 and 202611 allowed, 202612 too far.
		expect(await windowOf(w, wire, 202609)).toEqual(allRefused(CLOSED));
		expect(await windowOf(w, wire, 202610)).toEqual(ALLOWED);
		expect(await windowOf(w, wire, 202611)).toEqual(ALLOWED);
		expect(await windowOf(w, wire, 202612)).toEqual(allRefused(TOO_FAR));
		// One second later: Nov 15 00:00 in Buenos Aires, current 202611.
		vi.setSystemTime(new Date("2026-11-15T03:00:00Z"));
		expect(await windowOf(w, wire, 202610)).toEqual(allRefused(CLOSED));
		expect(await windowOf(w, wire, 202611)).toEqual(ALLOWED);
		expect(await windowOf(w, wire, 202612)).toEqual(ALLOWED);
		expect(await windowOf(w, wire, 202701)).toEqual(allRefused(TOO_FAR));
	});

	it("the book's zone decides the month, not the request's or the profile's: Tokyo is already December at 2026-11-30T16:00Z", async () => {
		const w = await arsWorld({
			startDay: 1,
			zone: "Asia/Tokyo",
			profileZone: "UTC",
			clockAfter: new Date("2026-11-30T16:00:00Z"),
			spend: false,
		});
		// The request says Los Angeles (Nov 30, 08:00) and the profile says UTC (Nov 30): both are November.
		const wire = wireOf(w, "America/Los_Angeles");
		expect(await windowOf(w, wire, THIS)).toEqual(allRefused(CLOSED));
		expect(await windowOf(w, wire, NEXT)).toEqual(ALLOWED);
		expect(await windowOf(w, wire, 202701)).toEqual(ALLOWED);
		expect(await windowOf(w, wire, 202702)).toEqual(allRefused(TOO_FAR));
	});

	it("the same instant in a UTC book is still November", async () => {
		const w = await arsWorld({
			startDay: 1,
			zone: "UTC",
			profileZone: "Asia/Tokyo",
			clockAfter: new Date("2026-11-30T16:00:00Z"),
			spend: false,
		});
		const wire = wireOf(w, "Asia/Tokyo");
		expect(await windowOf(w, wire, 202610)).toEqual(allRefused(CLOSED));
		expect(await windowOf(w, wire, THIS)).toEqual(ALLOWED);
		expect(await windowOf(w, wire, NEXT)).toEqual(ALLOWED);
		expect(await windowOf(w, wire, 202701)).toEqual(allRefused(TOO_FAR));
	});
});

describe.each(["v1", "trpc"] as const)("replay over %s", (kind) => {
	let n = 0;
	async function setup() {
		const w = await arsWorld();
		const wire: Wire =
			kind === "v1"
				? v1Wire(w, mobileFrom(`198.51.100.${150 + (n++ % 45)}`))
				: trpcWire(w);
		return { w, wire };
	}

	it("assign: the same ids and content return the first call's rows, read again, and write nothing", async () => {
		const { w, wire } = await setup();
		const body = assignBody(w, [["Dining", 10_000_000]]);
		const first = ok(await wire.assign(body));
		const again = ok(await wire.assign(body));
		expect(
			await adminDb.budgetMovement.count({ where: { bookId: w.bookId } }),
		).toBe(1);
		expect(again.result.movements).toEqual(first.result.movements);
		// Read after the write: nothing moves now, so before equals after.
		expect(lefts(w, first.result)).toEqual({ Dining: [-7_090_000, 2_910_000] });
		expect(lefts(w, again.result)).toEqual({ Dining: [2_910_000, 2_910_000] });
		expect(again.result.toAssign).toEqual({
			before: ars(90_000_000),
			after: ars(90_000_000),
		});
		expect(await figures(w)).toMatchObject({ left: 2_910_000 });
	});

	it("assign: the same id with other content is ID_REUSED (409), whatever differs", async () => {
		const { w, wire } = await setup();
		const body = assignBody(w, [["Dining", 10_000_000]]);
		ok(await wire.assign(body));
		const itemId = body.items[0]?.id as string;
		const same = {
			id: itemId,
			envelopeId: w.ids.Dining as string,
			amountMinor: 10_000_000,
		};
		const variants = [
			{ ...body, items: [{ ...same, amountMinor: 10_000_001 }] },
			{ ...body, items: [{ ...same, envelopeId: w.ids.Rent as string }] },
			{ ...body, mode: "set" as const },
			{ ...body, month: NEXT },
			// Another batch id with the same item id: the row's primary key is taken.
			{ ...body, batchId: uuid() },
		];
		for (const v of variants) {
			const o = refused(await wire.assign(v));
			expect(o.status).toBe(409);
			expect(says(o)).toBe("that id was already used for another change");
		}
		expect(
			await adminDb.budgetMovement.count({ where: { bookId: w.bookId } }),
		).toBe(1);
	});

	it("assign: a retry that adds an item to the batch is a replay of the first item; the added item is not written", async () => {
		const { w, wire } = await setup();
		const body = assignBody(w, [["Dining", 10_000_000]]);
		ok(await wire.assign(body));
		const extended = {
			...body,
			items: [
				...body.items,
				{
					id: uuid(),
					envelopeId: w.ids.Rent as string,
					amountMinor: 5_000_000,
				},
			],
		};
		const again = ok(await wire.assign(extended));
		expect(again.result.movements.map((m) => m.id)).toEqual([
			body.items[0]?.id,
		]);
		expect(
			await adminDb.budgetMovement.count({ where: { bookId: w.bookId } }),
		).toBe(1);
		expect(await figures(w, "Rent")).toMatchObject({ left: 0 });
	});

	it("move: replay on the same id; another amount, kind or direction is ID_REUSED", async () => {
		const { w, wire } = await setup();
		ok(await wire.assign(assignBody(w, [["Dining", 10_000_000]])));
		const body = moveBody(w, "Dining", "Rent", 2_000_000);
		const first = ok(await wire.move(body));
		const again = ok(await wire.move(body));
		expect(again.result.movements).toEqual(first.result.movements);
		expect(lefts(w, again.result)).toEqual({
			Dining: [910_000, 910_000],
			Rent: [2_000_000, 2_000_000],
		});
		for (const v of [
			{ ...body, amountMinor: 2_000_001 },
			{ ...body, kind: "COVER" as const },
			{ ...body, from: body.to, to: body.from },
		]) {
			const o = refused(await wire.move(v));
			expect(o.status).toBe(409);
			expect(says(o)).toBe("that id was already used for another change");
		}
		// 1 assign + 1 move.
		expect(
			await adminDb.budgetMovement.count({ where: { bookId: w.bookId } }),
		).toBe(2);
	});

	it("a retry after the month turns returns the original rows: replay runs before the month check", async () => {
		const { w, wire } = await setup();
		const assign = assignBody(w, [["Dining", 10_000_000]]);
		const first = ok(await wire.assign(assign));
		const move = moveBody(w, "Dining", "Rent", 2_000_000);
		ok(await wire.move(move));
		// December 10: 202611 has closed.
		vi.setSystemTime(new Date("2026-12-10T15:00:00Z"));
		const again = ok(await wire.assign(assign));
		expect(again.result.movements).toEqual(first.result.movements);
		const moveAgain = ok(await wire.move(move));
		expect(moveAgain.result.movements.map((m) => m.id)).toEqual([move.id]);
		// A new write for the closed month is refused.
		expect(
			says(refused(await wire.assign(assignBody(w, [["Dining", 1_000]])))),
		).toBe(CLOSED);
		expect(
			await adminDb.budgetMovement.count({ where: { bookId: w.bookId } }),
		).toBe(2);
	});

	it("a SET already at its amount writes no rows, and a retry is not a replay", async () => {
		const { w, wire } = await setup();
		const set = assignBody(w, [["Dining", 0]], { mode: "set" });
		const none = ok(await wire.assign(set));
		expect(none.result.movements).toEqual([]);
		expect(none.result.envelopes).toEqual([]);
		expect(none.result.toAssign).toEqual({
			before: ars(100_000_000),
			after: ars(100_000_000),
		});
		// Nothing to undo: tRPC answers an empty revert token, v1 no token.
		expect(none.undo).toEqual(
			kind === "v1"
				? null
				: { kind: "revert", mutation: "envelope.assign", rows: [] },
		);
		expect(await ledger(w)).toEqual([]);
		// The same ids again: still no rows.
		expect(ok(await wire.assign(set)).result.movements).toEqual([]);
		// Once Dining has money, the same SET (same batch and item ids) is a new write that takes it back.
		ok(await wire.assign(assignBody(w, [["Dining", 1_000_000]])));
		const taken = ok(await wire.assign(set));
		expect(shapes((await ledger(w)).filter((r) => r.kind === "SET"))).toEqual([
			["SET", "Dining", null, 1_000_000, THIS],
		]);
		expect(taken.result.movements.map((m) => m.id)).toEqual([set.items[0]?.id]);
		expect(lefts(w, taken.result)).toEqual({
			Dining: [-6_090_000, -7_090_000],
		});
	});

	it("undo: the same undo id and target replay the first undo; another target under that id is ID_REUSED", async () => {
		const { w, wire } = await setup();
		const a = ok(await wire.assign(assignBody(w, [["Dining", 10_000_000]])));
		const b = ok(await wire.assign(assignBody(w, [["Rent", 5_000_000]])));
		const input = {
			id: uuid(),
			target: { movementId: a.result.movements[0]?.id as string },
		};
		const first = ok(await wire.undo(input));
		const again = ok(await wire.undo(input));
		expect(again.result.movements).toEqual(first.result.movements);
		expect(lefts(w, again.result)).toEqual({
			Dining: [-7_090_000, -7_090_000],
		});
		// 2 assigns + 1 undo.
		expect(
			await adminDb.budgetMovement.count({ where: { bookId: w.bookId } }),
		).toBe(3);
		const other = refused(
			await wire.undo({
				id: input.id,
				target: { movementId: b.result.movements[0]?.id as string },
			}),
		);
		expect(other.status).toBe(409);
		expect(says(other)).toBe("that id was already used for another change");
		// After the month turns the retry still returns the first undo.
		vi.setSystemTime(new Date("2026-12-10T15:00:00Z"));
		expect(ok(await wire.undo(input)).result.movements).toEqual(
			first.result.movements,
		);
	});
});
