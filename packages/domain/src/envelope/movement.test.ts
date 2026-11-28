/**
 * The movement rules on a hand-built snapshot. Every expected value is
 * derived by hand from the numbers in the test, in minor units of the
 * book's currency: ARS has 2 decimals (ARS 1,000.00 = 100000), KWD 3
 * (KWD 1.500 = 1500) and JPY 0 (JPY 1500 = 1500).
 */
import { describe, expect, it } from "vitest";
import { EnvelopeError } from "./errors";
import {
	type AssignRequest,
	assignRows,
	checkEnvelope,
	checkMonth,
	type MovementSnapshot,
	type MoveRequest,
	matchesAssign,
	moveRow,
	type StoredMovementRow,
	sameRow,
	Tracker,
	takeBackCap,
} from "./movement";

const C = 202610;
const NEXT = 202611;

interface Figures {
	left?: Record<string, number>;
	assigned?: Record<string, number>;
	pool?: Record<number, number>;
}

/** Figures are keyed "envelope:month"; the pool by month. Anything unset is 0. */
function snap(
	f: Figures = {},
	currency = "ARS",
	current = C,
): MovementSnapshot {
	return {
		currency,
		current,
		envelopes: [
			{ id: "dining", archived: false },
			{ id: "rent", archived: false },
			{ id: "old", archived: true },
		],
		left: (id, m) => f.left?.[`${id}:${m}`] ?? 0,
		assigned: (id, m) => f.assigned?.[`${id}:${m}`] ?? 0,
		poolAssigned: (m) => f.pool?.[m] ?? 0,
	};
}

function refusal(fn: () => unknown): EnvelopeError {
	try {
		fn();
	} catch (e) {
		if (e instanceof EnvelopeError) return e;
		throw e;
	}
	throw new Error("expected a refusal");
}

describe("takeBackCap", () => {
	const base = { currentMonth: C, left: 0, assigned: 0, poolAssigned: 0 };

	it("this month and earlier: what the envelope holds, never below 0", () => {
		expect(takeBackCap({ ...base, month: C, left: 100_000 })).toBe(100_000);
		expect(takeBackCap({ ...base, month: C, left: -5_000 })).toBe(0);
		expect(takeBackCap({ ...base, month: C - 1, left: 700 })).toBe(700);
	});

	it("this month ignores Assigned and the pool", () => {
		expect(
			takeBackCap({
				...base,
				month: C,
				left: 900,
				assigned: 10,
				poolAssigned: 20,
			}),
		).toBe(900);
	});

	it("next month: the least of Left, Assigned there and what To assign gave", () => {
		const n = { ...base, month: NEXT };
		expect(
			takeBackCap({ ...n, left: 300, assigned: 500, poolAssigned: 800 }),
		).toBe(300);
		expect(
			takeBackCap({ ...n, left: 900, assigned: 500, poolAssigned: 800 }),
		).toBe(500);
		expect(
			takeBackCap({ ...n, left: 900, assigned: 500, poolAssigned: 120 }),
		).toBe(120);
		expect(
			takeBackCap({ ...n, left: -1, assigned: 500, poolAssigned: 800 }),
		).toBe(0);
		expect(
			takeBackCap({ ...n, left: 900, assigned: -4, poolAssigned: 800 }),
		).toBe(0);
	});
});

describe("checkMonth", () => {
	it("allows this month and the next", () => {
		expect(() => checkMonth(C, snap())).not.toThrow();
		expect(() => checkMonth(NEXT, snap())).not.toThrow();
	});

	it("refuses a closed month as MONTH_CLOSED", () => {
		expect(refusal(() => checkMonth(202609, snap())).code).toBe("MONTH_CLOSED");
	});

	it("refuses two months out as INVALID", () => {
		expect(refusal(() => checkMonth(202612, snap())).code).toBe("INVALID");
	});

	it("rolls the year: after 202612 comes 202701, then 202702 is too far", () => {
		const dec = snap({}, "ARS", 202612);
		expect(() => checkMonth(202701, dec)).not.toThrow();
		expect(refusal(() => checkMonth(202702, dec)).code).toBe("INVALID");
		expect(refusal(() => checkMonth(202611, dec)).code).toBe("MONTH_CLOSED");
	});
});

describe("checkEnvelope", () => {
	it("passes a live envelope, refuses an unknown or archived one", () => {
		expect(() => checkEnvelope("dining", snap())).not.toThrow();
		expect(refusal(() => checkEnvelope("nope", snap())).code).toBe("NOT_FOUND");
		expect(refusal(() => checkEnvelope("old", snap())).code).toBe("INVALID");
	});
});

describe("Tracker", () => {
	// Dining holds ARS 1,000.00 this month.
	const s = snap({ left: { [`dining:${C}`]: 100_000 } });
	const row = (
		minor: number,
		over: Partial<Parameters<Tracker["check"]>[0]> = {},
	) => ({
		from: "dining",
		to: "rent",
		month: C,
		minor,
		...over,
	});

	it("caps a move out at Left: exactly Left passes, one more minor unit does not", () => {
		const t = new Tracker(s);
		expect(() => t.check(row(100_000))).not.toThrow();
		const e = refusal(() => t.check(row(100_001)));
		expect(e.code).toBe("OVER_CAP");
		expect(e.availableMinor).toBe(100_000);
	});

	it("an overspent source can move nothing: the cap is 0, not negative", () => {
		const t = new Tracker(snap({ left: { [`dining:${C}`]: -2_500 } }));
		expect(refusal(() => t.check(row(1))).availableMinor).toBe(0);
	});

	it("money from To assign has no cap", () => {
		expect(() =>
			new Tracker(snap()).check(row(9_999_999, { from: null })),
		).not.toThrow();
	});

	it("a take back this month is capped at Left", () => {
		const t = new Tracker(s);
		expect(() => t.check(row(100_000, { to: null }))).not.toThrow();
		expect(
			refusal(() => t.check(row(100_001, { to: null }))).availableMinor,
		).toBe(100_000);
	});

	it("a take back next month is capped by Assigned there and the pool", () => {
		const n = snap({
			left: { [`dining:${NEXT}`]: 100_000 },
			assigned: { [`dining:${NEXT}`]: 60_000 },
			pool: { [NEXT]: 45_000 },
		});
		const t = new Tracker(n);
		const e = refusal(() => t.check(row(45_001, { to: null, month: NEXT })));
		expect(e.availableMinor).toBe(45_000);
		expect(() => t.check(row(45_000, { to: null, month: NEXT }))).not.toThrow();
	});

	it("caps each row against the rows before it", () => {
		const t = new Tracker(s);
		const first = row(70_000);
		t.check(first);
		t.apply(first);
		expect(t.left("dining", C)).toBe(30_000);
		expect(t.left("rent", C)).toBe(70_000);
		expect(t.assigned("dining", C)).toBe(-70_000);
		expect(refusal(() => t.check(row(30_001))).availableMinor).toBe(30_000);
	});

	it("a take back lowers the pool figure the next-month cap reads", () => {
		const n = snap({
			left: { [`dining:${NEXT}`]: 100_000, [`rent:${NEXT}`]: 100_000 },
			assigned: { [`dining:${NEXT}`]: 100_000, [`rent:${NEXT}`]: 100_000 },
			pool: { [NEXT]: 150_000 },
		});
		const t = new Tracker(n);
		const back = { from: "dining", to: null, month: NEXT, minor: 100_000 };
		t.check(back);
		t.apply(back);
		// The pool gave 150,000; 100,000 is back, so 50,000 is left to take back.
		expect(t.takeBackCap("rent", NEXT)).toBe(50_000);
	});
});

describe("assignRows", () => {
	const s = snap({
		left: { [`dining:${C}`]: 100_000, [`rent:${C}`]: 20_000 },
		assigned: { [`dining:${C}`]: 150_000, [`rent:${C}`]: 20_000 },
	});
	const req = (
		mode: "add" | "set",
		amountMinor: number,
		extra: Partial<AssignRequest> = {},
	): AssignRequest => ({
		batchId: "b1",
		month: C,
		mode,
		items: [{ id: "i1", envelopeId: "dining", amountMinor }],
		...extra,
	});

	it("add of a positive amount writes an ASSIGN from To assign, uncapped", () => {
		expect(assignRows(req("add", 5_000_000), s)).toEqual([
			{
				id: "i1",
				month: C,
				from: null,
				to: "dining",
				minor: 5_000_000,
				kind: "ASSIGN",
				batchId: "b1",
			},
		]);
	});

	it("add of a negative amount is an UNASSIGN capped at Left", () => {
		const rows = assignRows(req("add", -100_000), s);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			kind: "UNASSIGN",
			from: "dining",
			to: null,
			minor: 100_000,
		});
		expect(
			refusal(() => assignRows(req("add", -100_001), s)).availableMinor,
		).toBe(100_000);
	});

	it("SET this month is the difference and is never capped (B5)", () => {
		// Assigned 150,000, Left 100,000: setting to 0 takes back 150,000, more than Left.
		const rows = assignRows(req("set", 0), s);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({
			kind: "SET",
			from: "dining",
			to: null,
			minor: 150_000,
		});
	});

	it("SET up writes the positive difference as a SET into the envelope", () => {
		expect(assignRows(req("set", 200_000), s)[0]).toMatchObject({
			kind: "SET",
			from: null,
			to: "dining",
			minor: 50_000,
		});
	});

	it("SET to the current Assigned writes no row", () => {
		expect(assignRows(req("set", 150_000), s)).toEqual([]);
		expect(assignRows(req("add", 0), s)).toEqual([]);
	});

	it("SET next month may not hand back more than the cap", () => {
		const n = snap({
			left: { [`dining:${NEXT}`]: 100_000 },
			assigned: { [`dining:${NEXT}`]: 150_000 },
			pool: { [NEXT]: 150_000 },
		});
		const next = req("set", 0, { month: NEXT });
		expect(refusal(() => assignRows(next, n)).availableMinor).toBe(100_000);
		expect(assignRows(req("set", 50_000, { month: NEXT }), n)[0]).toMatchObject(
			{
				minor: 100_000,
			},
		);
	});

	it("refuses an unknown or archived envelope before any cap", () => {
		// Both hold 0, so a take back of 50,000 is over the cap of 0: the envelope check must come first.
		const back = (envelopeId: string) =>
			req("add", 0, {
				items: [{ id: "i1", envelopeId, amountMinor: -50_000 }],
			});
		expect(refusal(() => assignRows(back("old"), s)).code).toBe("INVALID");
		expect(refusal(() => assignRows(back("nope"), s)).code).toBe("NOT_FOUND");
	});

	it("caps the items of one batch against the items before them", () => {
		const batch = req("add", 0, {
			items: [
				{ id: "i1", envelopeId: "rent", amountMinor: 30_000 },
				{ id: "i2", envelopeId: "rent", amountMinor: -50_000 },
			],
		});
		// Rent holds 20,000, then 30,000 more: 50,000 is exactly the cap.
		expect(assignRows(batch, s)).toHaveLength(2);
		batch.items = [
			{ id: "i1", envelopeId: "rent", amountMinor: 30_000 },
			{ id: "i2", envelopeId: "rent", amountMinor: -50_001 },
		];
		expect(refusal(() => assignRows(batch, s)).availableMinor).toBe(50_000);
	});
});

describe("moveRow", () => {
	const s = snap({ left: { [`dining:${C}`]: 100_000 } });
	const mv = (over: Partial<MoveRequest>): MoveRequest => ({
		id: "m1",
		month: C,
		from: "dining",
		to: "rent",
		amountMinor: 40_000,
		kind: "MOVE",
		...over,
	});

	it("builds the row with no batch", () => {
		expect(moveRow(mv({}), s)).toEqual({
			id: "m1",
			month: C,
			from: "dining",
			to: "rent",
			minor: 40_000,
			kind: "MOVE",
			batchId: null,
		});
	});

	it("refuses the same place, and kinds with the wrong ends", () => {
		const code = (r: MoveRequest) => refusal(() => moveRow(r, s)).code;
		expect(code(mv({ to: "dining" }))).toBe("INVALID");
		expect(code(mv({ from: null, to: null, kind: "COVER" }))).toBe("INVALID");
		expect(code(mv({ kind: "UNASSIGN" }))).toBe("INVALID");
		expect(code(mv({ from: null, to: null, kind: "UNASSIGN" }))).toBe(
			"INVALID",
		);
		expect(code(mv({ from: null, kind: "MOVE" }))).toBe("INVALID");
		expect(code(mv({ to: null, kind: "MOVE" }))).toBe("INVALID");
		expect(code(mv({ to: null, kind: "COVER" }))).toBe("INVALID");
	});

	it("cover from To assign and take back are allowed shapes", () => {
		expect(moveRow(mv({ from: null, kind: "COVER" }), s).from).toBeNull();
		expect(moveRow(mv({ to: null, kind: "UNASSIGN" }), s).to).toBeNull();
	});

	it("checks the envelope names, then the cap", () => {
		// Each of these is also over the cap (100,001 against Left 100,000, or 1 against 0), so the order shows.
		const over = { amountMinor: 100_001 };
		expect(refusal(() => moveRow(mv({ ...over, to: "nope" }), s)).code).toBe(
			"NOT_FOUND",
		);
		expect(refusal(() => moveRow(mv({ ...over, to: "old" }), s)).code).toBe(
			"INVALID",
		);
		expect(
			refusal(() => moveRow(mv({ from: "old", amountMinor: 1 }), s)).code,
		).toBe("INVALID");
		expect(
			refusal(() => moveRow(mv({ from: "nope", amountMinor: 1 }), s)).code,
		).toBe("NOT_FOUND");
		expect(refusal(() => moveRow(mv({ amountMinor: 100_001 }), s)).code).toBe(
			"OVER_CAP",
		);
		expect(moveRow(mv({ amountMinor: 100_000 }), s).minor).toBe(100_000);
	});
});

describe("sameRow and matchesAssign across decimals", () => {
	const stored = (
		over: Partial<StoredMovementRow> & { amount: string },
	): StoredMovementRow => ({
		id: "i1",
		month: C,
		fromEnvelopeId: null,
		toEnvelopeId: "dining",
		kind: "ASSIGN",
		...over,
		amount: { toString: () => over.amount },
	});
	const row = (minor: number) => ({
		id: "i1",
		month: C,
		from: null,
		to: "dining",
		minor,
		kind: "ASSIGN" as const,
		batchId: "b1",
	});
	const add = (amountMinor: number): AssignRequest => ({
		batchId: "b1",
		month: C,
		mode: "add",
		items: [{ id: "i1", envelopeId: "dining", amountMinor }],
	});

	// ARS 1,545.00 = 154500, KWD 1.500 = 1500, JPY 1500 = 1500.
	it.each([
		["ARS", "1545.00", 154_500, 1_545],
		["KWD", "1.500", 1_500, 1_500_000],
		["JPY", "1500", 1_500, 15],
	])(
		"%s: %s is %i minor units, not a neighbor's scale",
		(cur, amount, minor, wrong) => {
			expect(sameRow(stored({ amount }), row(minor), cur)).toBe(true);
			expect(sameRow(stored({ amount }), row(wrong), cur)).toBe(false);
			expect(matchesAssign(add(minor), cur)([stored({ amount })])).toBe(true);
			expect(matchesAssign(add(wrong), cur)([stored({ amount })])).toBe(false);
		},
	);

	it("sameRow compares id, month, both ends and kind too", () => {
		const x = stored({ amount: "10.00" });
		const same = row(1_000);
		expect(sameRow(x, same, "ARS")).toBe(true);
		expect(sameRow(x, { ...same, id: "i2" }, "ARS")).toBe(false);
		expect(sameRow(x, { ...same, month: NEXT }, "ARS")).toBe(false);
		expect(sameRow(x, { ...same, from: "rent" }, "ARS")).toBe(false);
		expect(sameRow(x, { ...same, to: "rent" }, "ARS")).toBe(false);
		expect(sameRow(x, { ...same, kind: "SET" }, "ARS")).toBe(false);
	});

	it("matchesAssign add: a negative item matches an UNASSIGN from the envelope", () => {
		const back = stored({
			kind: "UNASSIGN",
			fromEnvelopeId: "dining",
			toEnvelopeId: null,
			amount: "10.00",
		});
		expect(matchesAssign(add(-1_000), "ARS")([back])).toBe(true);
		expect(matchesAssign(add(1_000), "ARS")([back])).toBe(false);
		expect(
			matchesAssign(add(-1_000), "ARS")([stored({ amount: "10.00" })]),
		).toBe(false);
	});

	it("matchesAssign set: any amount, but only SET rows of the month and items", () => {
		const set: AssignRequest = { ...add(0), mode: "set" };
		expect(
			matchesAssign(set, "ARS")([stored({ kind: "SET", amount: "77.00" })]),
		).toBe(true);
		expect(matchesAssign(set, "ARS")([stored({ amount: "77.00" })])).toBe(
			false,
		);
		expect(
			matchesAssign(
				set,
				"ARS",
			)([stored({ kind: "SET", amount: "77.00", month: NEXT })]),
		).toBe(false);
		expect(
			matchesAssign(
				set,
				"ARS",
			)([stored({ kind: "SET", amount: "77.00", id: "other" })]),
		).toBe(false);
	});

	it("matchesAssign checks stored rows against items, not the reverse (PR0 pin)", () => {
		const two: AssignRequest = {
			...add(1_000),
			items: [
				{ id: "i1", envelopeId: "dining", amountMinor: 1_000 },
				{ id: "i2", envelopeId: "rent", amountMinor: 500 },
			],
		};
		expect(matchesAssign(two, "ARS")([stored({ amount: "10.00" })])).toBe(true);
	});
});
