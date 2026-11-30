/**
 * The close rules a device runs (PR1 of docs/roadmap/slice-device-month-close.md).
 * Hand-derived in pesos (ARS, book currency, minor units are centavos) with a
 * USD debt valued at the blue rate, 1 USD = 1,545 ARS (1,560 later).
 *
 * Book: starts August 2026, today in October.
 *
 *   Aug  money in 1,000,000. Assigned: food 300,000, fun 200,000,
 *        rent (a bill) 400,000, save 100,000 (a Monthly envelope, rule Sweep
 *        to food). Spent: food -350,000, fun -150,000.
 *        food   Left -50,000 -> overspent 50,000, carries nothing
 *        fun    Left  50,000 -> Return: 50,000 back to To assign
 *        rent   Left 400,000 -> a bill always carries
 *        save   Left 100,000 -> Sweep: 100,000 into food
 *        month: in 1,000,000, assigned 1,000,000, overspent 50,000, returned 50,000
 *   Sep  nothing assigned or earned. Spent: rent -400,000, food -30,000.
 *        food   carry-in 100,000 (the sweep), Left 70,000, carries it
 *        rent   carry-in 400,000, Left 0
 *        month: in 0, assigned 0, overspent 0, returned 0
 */
import { describe, expect, it } from "vitest";
import type { LoadedBook } from "./book-source";
import { checkpointAt, type StoredCheckpoint } from "./checkpoint";
import {
	type ActivityEntry,
	computeBook,
	type EngineEnvelope,
	type EngineInput,
} from "./engine";
import {
	closeCheckpoint,
	closeSummary,
	effectToday,
	heldAt,
	type MonthCloseSummary,
	needsFunding,
	planFundRows,
	summaryDiffers,
} from "./month-close";
import type { ReplayEvent } from "./splits-replay";

const AUG = 202608;
const SEP = 202609;
const OCT = 202610;

const envelopes: EngineEnvelope[] = [
	{
		id: "food",
		kind: "MONTHLY",
		leftoverRule: "CARRY",
		sweepToId: null,
		categoryIds: ["c-food"],
	},
	{
		id: "fun",
		kind: "MONTHLY",
		leftoverRule: "RETURN",
		sweepToId: null,
		categoryIds: ["c-fun"],
	},
	{
		id: "rent",
		kind: "BILL",
		leftoverRule: "CARRY",
		sweepToId: null,
		categoryIds: ["c-rent"],
	},
	{
		id: "save",
		kind: "MONTHLY",
		leftoverRule: "SWEEP",
		sweepToId: "food",
		categoryIds: [],
	},
	{
		id: "else",
		kind: "NONE",
		leftoverRule: "CARRY",
		sweepToId: null,
		categoryIds: [],
	},
];

const spent = (
	id: string,
	month: number,
	minor: number,
	categoryId: string,
): ActivityEntry => ({
	id,
	month,
	date: `${Math.floor(month / 100)}-${String(month % 100).padStart(2, "0")}-10`,
	minor,
	source: "SPENT",
	categoryId,
});

const mv = (id: string, month: number, to: string, minor: number) => ({
	id,
	month,
	from: null,
	to,
	minor,
});

const input: EngineInput = {
	startMonth: AUG,
	currentMonth: OCT,
	defaultEnvelopeId: "else",
	envelopes,
	moneyIn: [{ id: "in1", month: AUG, minor: 1_000_000, source: "INCOME" }],
	movements: [
		mv("m1", AUG, "food", 300_000),
		mv("m2", AUG, "fun", 200_000),
		mv("m3", AUG, "rent", 400_000),
		mv("m4", AUG, "save", 100_000),
	],
	activity: [
		spent("e1", AUG, -350_000, "c-food"),
		spent("e2", AUG, -150_000, "c-fun"),
		spent("e3", SEP, -400_000, "c-rent"),
		spent("e4", SEP, -30_000, "c-food"),
	],
	splits: [],
};

const state = computeBook(input);
const close = (month: number, events: ReplayEvent[] = []) =>
	closeSummary({ input, state, month, currency: "ARS", events });

describe("closeSummary", () => {
	it("August: each envelope's numbers, the rule's effect and the month totals", () => {
		const s = close(AUG);
		expect(s).toMatchObject({
			month: AUG,
			currency: "ARS",
			moneyIn: 1_000_000,
			assigned: 1_000_000,
			overspent: 50_000,
			returned: 50_000,
			held: [],
		});
		const by = (id: string) => s.envelopes.find((e) => e.id === id);
		expect(by("food")).toEqual({
			id: "food",
			carryIn: 0,
			assigned: 300_000,
			activity: -350_000,
			left: -50_000,
			rule: "CARRY",
			sweepToId: null,
			carried: 0,
			returned: 0,
			swept: 0,
			overspent: 50_000,
		});
		expect(by("fun")).toMatchObject({
			left: 50_000,
			rule: "RETURN",
			returned: 50_000,
			carried: 0,
		});
		expect(by("rent")).toMatchObject({ left: 400_000, carried: 400_000 });
		expect(by("save")).toMatchObject({
			left: 100_000,
			rule: "SWEEP",
			sweepToId: "food",
			swept: 100_000,
			carried: 0,
		});
	});

	it("September: the sweep arrives as food's carry-in and the bill is paid off", () => {
		const s = close(SEP);
		expect(s).toMatchObject({
			moneyIn: 0,
			assigned: 0,
			overspent: 0,
			returned: 0,
		});
		const by = (id: string) => s.envelopes.find((e) => e.id === id);
		expect(by("food")).toMatchObject({
			carryIn: 100_000,
			activity: -30_000,
			left: 70_000,
			carried: 70_000,
		});
		expect(by("rent")).toMatchObject({
			carryIn: 400_000,
			activity: -400_000,
			left: 0,
			carried: 0,
		});
	});

	it("links record today's routing, or the routing the month closed with when kept", () => {
		expect(close(AUG).links).toEqual({
			"c-food": "food",
			"c-fun": "fun",
			"c-rent": "rent",
		});
		const kept = closeSummary({
			input: {
				...input,
				closedLinks: new Map([[AUG, new Map([["c-food", "fun"]])]]),
			},
			state,
			month: AUG,
			currency: "ARS",
			events: [],
		});
		expect(kept.links).toEqual({ "c-food": "fun" });
	});

	it("a month that closed under a snapshot keeps its rule: food was Return then, so 50,000 would go back", () => {
		const s = closeSummary({
			input: {
				...input,
				closedRules: new Map([
					[
						SEP,
						new Map([["food", { rule: "RETURN" as const, sweepToId: null }]]),
					],
				]),
			},
			state,
			month: SEP,
			currency: "ARS",
			events: [],
		});
		const food = s.envelopes.find((e) => e.id === "food");
		// The snapshot wins over food's rule today (Carry): Left 70,000 returns, none carries.
		expect(food).toMatchObject({
			rule: "RETURN",
			returned: 70_000,
			carried: 0,
		});
	});
});

describe("heldAt", () => {
	const front = (
		id: string,
		who: string,
		month: number,
		native: number,
		value: number,
	): ReplayEvent => ({
		id,
		kind: "FRONT",
		counterparty: who,
		currency: "USD",
		date: `2026-${String(month % 100).padStart(2, "0")}-12`,
		month,
		native,
		value,
	});
	const recv = (
		id: string,
		who: string,
		month: number,
		native: number,
		cash: number,
	): ReplayEvent => ({
		id,
		kind: "RECV",
		counterparty: who,
		currency: "USD",
		date: `2026-${String(month % 100).padStart(2, "0")}-20`,
		month,
		native,
		cash,
		status: "FINALIZED",
	});

	// Juan: 20.00 USD fronted in August at 1,545 = 30,900.00 ARS; 10.00 USD more
	// fronted on September 12 at 1,560 = 15,600.00; 5.00 USD paid back on
	// September 20 (the replay runs by date, so the payment comes last).
	// Paz: 10.00 USD fronted in August and repaid in full in August.
	const events: ReplayEvent[] = [
		front("f1", "user:juan", AUG, 2000, 3_090_000),
		front("f2", "user:paz", AUG, 1000, 1_545_000),
		recv("r1", "user:paz", AUG, 1000, 1_545_000),
		recv("r2", "user:juan", SEP, 500, 772_500),
		front("f3", "user:juan", SEP, 1000, 1_560_000),
	];

	it("at August: Juan holds 20.00 USD valued 30,900.00 ARS; Paz repaid in full, so not listed", () => {
		expect(heldAt(events, AUG)).toEqual([
			{
				counterparty: "user:juan",
				currency: "USD",
				native: 2000,
				held: 3_090_000,
			},
		]);
	});

	it("at September: 30.00 USD held at 46,500.00, and 5.00 repaid releases a sixth of that basis", () => {
		// 20.00 + 10.00 = 30.00 USD, basis 3,090,000 + 1,560,000 = 4,650,000
		// (1,550 an average). 5.00 repaid releases 4,650,000 * 500 / 3000 =
		// 775,000, leaving 25.00 USD at basis 3,875,000.
		expect(heldAt(events, SEP)).toEqual([
			{
				counterparty: "user:juan",
				currency: "USD",
				native: 2500,
				held: 3_875_000,
			},
		]);
	});

	it("events after the month are not counted", () => {
		expect(heldAt(events, AUG - 1)).toEqual([]);
	});

	it("the summary carries it", () => {
		expect(close(AUG, events).held).toEqual(heldAt(events, AUG));
	});
});

describe("summaryDiffers", () => {
	const base = close(AUG);
	const edit = (f: (s: MonthCloseSummary) => void): MonthCloseSummary => {
		const copy = JSON.parse(JSON.stringify(base)) as MonthCloseSummary;
		f(copy);
		return copy;
	};

	it("the same close, and an envelope added later with nothing in it, are no change", () => {
		expect(summaryDiffers(base, close(AUG))).toBe(false);
		const later = edit((s) =>
			s.envelopes.push({
				id: "new",
				carryIn: 0,
				assigned: 0,
				activity: 0,
				left: 0,
				rule: "CARRY",
				sweepToId: null,
				carried: 0,
				returned: 0,
				swept: 0,
				overspent: 0,
			}),
		);
		expect(summaryDiffers(base, later)).toBe(false);
	});

	it("order of envelopes and of held lines does not matter", () => {
		const held = {
			counterparty: "user:juan",
			currency: "USD",
			native: 2000,
			held: 3_090_000,
		};
		const a = edit((s) => {
			s.held = [held, { ...held, counterparty: "user:paz" }];
		});
		const b = edit((s) => {
			s.held = [{ ...held, counterparty: "user:paz" }, held];
			s.envelopes.reverse();
		});
		expect(summaryDiffers(a, b)).toBe(false);
	});

	it("a change to any amount, held value or where a sweep goes is a change", () => {
		expect(
			summaryDiffers(
				base,
				edit((s) => {
					s.moneyIn += 1;
				}),
			),
		).toBe(true);
		expect(
			summaryDiffers(
				base,
				edit((s) => {
					s.returned -= 1;
				}),
			),
		).toBe(true);
		expect(
			summaryDiffers(
				base,
				edit((s) => {
					const save = s.envelopes.find((e) => e.id === "save");
					if (save) save.sweepToId = "fun";
				}),
			),
		).toBe(true);
		expect(
			summaryDiffers(
				base,
				edit((s) => {
					s.held = [
						{ counterparty: "user:juan", currency: "USD", native: 1, held: 1 },
					];
				}),
			),
		).toBe(true);
	});

	it("links and the currency label are not part of the comparison", () => {
		expect(
			summaryDiffers(
				base,
				edit((s) => {
					s.links = {};
				}),
			),
		).toBe(false);
	});
});

describe("effectToday", () => {
	const stale = (): StoredCheckpoint =>
		checkpointAt(state, AUG, { missingRates: [], print: "p" });
	// August's food spending is corrected to -250,000 after the close: food
	// Left 50,000 (carries) instead of -50,000 (overspent).
	const corrected: EngineInput = {
		...input,
		activity: input.activity.map((a) =>
			a.id === "e1" ? { ...a, minor: -250_000 } : a,
		),
	};
	const after = computeBook(corrected);

	it("a closed month's correction moves To assign by the overspend it removes and food's Left by the carry it adds", () => {
		const r = effectToday({
			input: corrected,
			state: after,
			stale: stale(),
			earliestMonth: AUG,
			changeId: "chg-1",
			at: "2026-10-20T12:00:00.000Z",
		});
		// Before: August overspent 50,000 came out of To assign. After: none does.
		expect(r).toEqual({
			changeId: "chg-1",
			at: "2026-10-20T12:00:00.000Z",
			earliestMonth: AUG,
			toAssign: 50_000,
			envelopes: [{ id: "food", delta: 50_000 }],
		});
	});

	it("no stale checkpoint, or one already at the current month, gives nothing", () => {
		const p = {
			input: corrected,
			state: after,
			earliestMonth: AUG,
			changeId: "c",
			at: "t",
		};
		expect(effectToday({ ...p, stale: null })).toBeNull();
		expect(effectToday({ ...p, stale: { ...stale(), month: OCT } })).toBeNull();
	});

	it("nothing changed, nothing to report: zero To assign and no envelopes", () => {
		const r = effectToday({
			input,
			state,
			stale: stale(),
			earliestMonth: AUG,
			changeId: "c",
			at: "t",
		});
		expect(r).toMatchObject({ toAssign: 0, envelopes: [] });
	});
});

describe("closeCheckpoint", () => {
	const periods = [{ fromMonth: AUG, startDay: 1 }];
	const augRate = {
		currency: "USD",
		rateType: "blue",
		date: "2026-08-20",
		rowId: "e-a",
	};
	const sepRate = { ...augRate, date: "2026-09-05", rowId: "e-s" };
	const loaded: Pick<
		LoadedBook,
		"missingRates" | "approximate" | "periods" | "prints" | "checkpoint"
	> = {
		checkpoint: null,
		missingRates: [augRate, sepRate],
		approximate: [
			{ rowId: "e-a", date: "2026-08-20" },
			{ rowId: "e-s", date: "2026-09-05" },
		],
		periods,
		prints: new Map([[AUG, "print-aug"]]),
	};

	it("August's checkpoint carries only August's missing and approximate rows, the print and the carry", () => {
		const cp = closeCheckpoint(loaded, state, AUG);
		expect(cp).toMatchObject({
			v: 1,
			month: AUG,
			// Into September: rent 400,000 and the 100,000 swept into food.
			carry: { rent: 400_000, food: 100_000 },
			missingRates: [augRate],
			approximate: [{ rowId: "e-a", date: "2026-08-20" }],
			print: "print-aug",
		});
	});

	it("September's carries both months' rows; a month with no print gets an empty one", () => {
		const cp = closeCheckpoint(loaded, state, SEP);
		expect(cp.missingRates).toEqual([augRate, sepRate]);
		expect(cp.approximate).toHaveLength(2);
		expect(cp.print).toBe("");
	});

	// A pass that started at August's checkpoint loaded only September on:
	// what it valued finds September's gap, and August's gap is only in the
	// checkpoint it started from. The close it writes keeps both.
	describe("a pass that started from a cached checkpoint", () => {
		const startedFrom = checkpointAt(state, AUG, {
			missingRates: [augRate],
			approximate: [{ rowId: "e-a", date: "2026-08-20" }],
			print: "print-aug",
		});
		const later: typeof loaded = {
			...loaded,
			checkpoint: startedFrom,
			missingRates: [sepRate],
			approximate: [{ rowId: "e-s", date: "2026-09-05" }],
		};

		it("keeps the missing and approximate rows from before the cut", () => {
			const cp = closeCheckpoint(later, state, SEP);
			expect(cp.missingRates).toEqual([augRate, sepRate]);
			expect(cp.approximate).toEqual([
				{ rowId: "e-a", date: "2026-08-20" },
				{ rowId: "e-s", date: "2026-09-05" },
			]);
		});

		it("is the checkpoint a pass from the start writes, when the loader already merged the cut's rows", () => {
			const merged = closeCheckpoint(
				{ ...later, missingRates: [augRate, sepRate] },
				state,
				SEP,
			);
			expect(merged).toEqual(closeCheckpoint(later, state, SEP));
			expect(merged).toEqual(closeCheckpoint(loaded, state, SEP));
		});
	});
});

describe("needsFunding", () => {
	const limits = {
		fundingSource: "TARGETS" as const,
		planFundFrom: null,
		current: OCT,
	};

	it("a Limits month with no PLAN_FUND rows needs funding, mid-month included", () => {
		expect(needsFunding(limits, 0)).toBe(true);
	});

	it("any PLAN_FUND row means funded (the only top-up after that is a limit delta)", () => {
		expect(needsFunding(limits, 1)).toBe(false);
		expect(needsFunding(limits, 7)).toBe(false);
	});

	it("an income-funded book never funds", () => {
		expect(needsFunding({ ...limits, fundingSource: "INCOME" }, 0)).toBe(false);
	});

	it("a switch to Limits funds from the next month on", () => {
		expect(needsFunding({ ...limits, planFundFrom: OCT + 1 }, 0)).toBe(false);
		expect(needsFunding({ ...limits, planFundFrom: OCT }, 0)).toBe(true);
		expect(needsFunding({ ...limits, planFundFrom: OCT - 1 }, 0)).toBe(true);
	});
});

describe("planFundRows", () => {
	const row = (id: string, need: number | null) => ({
		id,
		target: need === null ? null : { need: { minor: need } },
	});

	it("gives each envelope with a need its need, in the view's order, from nowhere", () => {
		const rows = planFundRows([
			{
				envelopes: [row("rent", 1_545_000), row("fun", 0), row("loose", null)],
			},
			{ envelopes: [row("food", 250_000)] },
		]);
		expect(rows).toEqual([
			{
				kind: "PLAN_FUND",
				fromEnvelopeId: null,
				toEnvelopeId: "rent",
				minor: 1_545_000,
			},
			{
				kind: "PLAN_FUND",
				fromEnvelopeId: null,
				toEnvelopeId: "food",
				minor: 250_000,
			},
		]);
	});

	it("no needs, no rows", () => {
		expect(
			planFundRows([{ envelopes: [row("a", 0), row("b", null)] }]),
		).toEqual([]);
		expect(planFundRows([])).toEqual([]);
	});
});
