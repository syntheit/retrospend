/**
 * Which envelopes of a Limits book have a limit, and what the hero, the
 * group, the row and the notice say with it. ARS pesos, by hand. Groceries
 * has a standing 1,000 with 400 spent (Left 600); X sits in its group, and
 * each case gives X its kind, target, money and spending.
 */
import { describe, expect, it } from "vitest";
import { computeBook, type EngineInput } from "./engine";
import { buildMonthView, type ViewBook } from "./month-view";

const m = (pesos: number) => pesos * 100;
const DEC = 202612;

interface X {
	kind?: "MONTHLY" | "NONE";
	/** A standing limit, and the month it started. */
	target?: number;
	from?: number;
	/** The standing target is in a currency without a rate today. */
	noRate?: boolean;
	/** What X was assigned in the month, and the part that plan funding gave. */
	assigned?: number;
	funded?: number;
	spent?: number;
	/** What Groceries still has assigned (1,000 unless some was moved out). */
	groceries?: number;
}

function view(
	x: X,
	o: { style?: "LIMITS" | "FLEX"; month?: number; onIncome?: boolean } = {},
) {
	const month = o.month ?? DEC;
	const style = o.style ?? "LIMITS";
	const day = `${String(month).slice(0, 4)}-${String(month).slice(4)}-10`;
	const envelopes = [
		{ id: "groceries", kind: "MONTHLY" as const, target: 1_000, from: 202610 },
		{
			id: "x",
			kind: x.kind ?? "NONE",
			target: x.target ?? null,
			from: x.from ?? 202610,
		},
	];
	const give = (id: string, pesos: number) =>
		pesos ? [{ id, month, from: null, to: id, minor: m(pesos) }] : [];
	const spend = (id: string, pesos: number) =>
		pesos
			? [
					{
						id: `s-${id}`,
						month,
						date: day,
						minor: -m(pesos),
						source: "SPENT" as const,
						categoryId: id,
					},
				]
			: [];
	const input: EngineInput = {
		startMonth: 202610,
		currentMonth: DEC,
		defaultEnvelopeId: "x",
		envelopes: envelopes.map((e) => ({
			id: e.id,
			kind: e.kind,
			leftoverRule: "RETURN",
			sweepToId: null,
			categoryIds: [e.id],
		})),
		moneyIn: [],
		activity: [...spend("groceries", 400), ...spend("x", x.spent ?? 0)],
		movements: [
			...give("groceries", x.groceries ?? 1_000),
			...give("x", x.assigned ?? 0),
		],
		splits: [],
	};
	const book: ViewBook = {
		id: "book",
		style,
		fundingSource: style === "LIMITS" ? "TARGETS" : "INCOME",
		currency: "ARS",
		startMonth: 202610,
		weekStartDay: 1,
		periods: [{ fromMonth: 202610, startDay: 1 }],
		defaultEnvelopeId: "x",
		groups: [{ id: "food", name: "Food", role: "SPENDING", order: 0 }],
		envelopes: envelopes.map((e, order) => ({
			id: e.id,
			name: e.id,
			icon: null,
			color: null,
			kind: e.kind,
			groupId: "food",
			order,
			categoryIds: [e.id],
			archived: false,
			target:
				e.target === null || (e.id === "x" && x.noRate)
					? null
					: {
							kind: "MONTHLY" as const,
							amount: m(e.target),
							mode: "SET_ASIDE" as const,
							cadence: "MONTH" as const,
						},
			targetStartMonth: e.target === null ? null : e.from,
			foreign: null,
			targetIncomplete: e.id === "x" && x.noRate === true,
		})),
	};
	const funding = new Map([["groceries", m(1_000)]]);
	if (x.funded) funding.set("x", m(x.funded));
	const { dto, leftToSpend } = buildMonthView({
		book,
		input,
		state: computeBook(input, month),
		month,
		today: "2026-12-10",
		missingRates: [],
		planFunding: o.onIncome ? null : funding,
	});
	const row = dto.groups[0]?.envelopes.find((e) => e.id === "x");
	return {
		hero: dto.verdict.lead.amount.minor / 100,
		group: (dto.groups[0]?.totals.limitLeft?.minor ?? Number.NaN) / 100,
		spending: leftToSpend.spendingLeft / 100,
		limits: dto.verdict.limits && {
			limit: dto.verdict.limits.limit.minor / 100,
			spent: dto.verdict.limits.spent.minor / 100,
		},
		has: row?.hasLimit,
		left: (row?.left.minor ?? Number.NaN) / 100,
		over: row?.status === "OVERSPENT",
		notice: dto.verdict.over.minor / 100,
	};
}

describe("an envelope with a limit counts, any other only tracks", () => {
	it.each<
		[string, X, { hero: number; has: boolean; left: number; over: number }]
	>([
		[
			"500 this month, spent 100",
			{ assigned: 500, funded: 500, spent: 100 },
			{ hero: 1_000, has: true, left: 400, over: 0 },
		],
		[
			"500 this month, spent 650",
			{ assigned: 500, funded: 500, spent: 650 },
			{ hero: 450, has: true, left: -150, over: 150 },
		],
		[
			"pegged: 300 from the move, spent 350",
			{ assigned: 300, spent: 350 },
			{ hero: 600, has: false, left: -50, over: 0 },
		],
		[
			"pegged 300, then 500 this month (200 of it funding)",
			{ assigned: 500, funded: 200, spent: 300 },
			{ hero: 800, has: true, left: 200, over: 0 },
		],
		[
			"100 moved in from Groceries",
			{ assigned: 100, groceries: 900 },
			{ hero: 500, has: false, left: 100, over: 0 },
		],
		[
			"400 moved in, then a limit of 300 (funding -100)",
			{ assigned: 300, funded: -100 },
			{ hero: 900, has: true, left: 300, over: 0 },
		],
		[
			"Monthly without a target, spent 30",
			{ kind: "MONTHLY", spent: 30 },
			{ hero: 600, has: false, left: -30, over: 0 },
		],
		[
			"a standing 500 with 800 this month, spent 600",
			{
				kind: "MONTHLY",
				target: 500,
				assigned: 800,
				funded: 800,
				spent: 600,
			},
			{ hero: 800, has: true, left: 200, over: 0 },
		],
		[
			"a standing 500 not funded yet, spent 100",
			{ kind: "MONTHLY", target: 500, from: DEC, spent: 100 },
			{ hero: 500, has: true, left: -100, over: 100 },
		],
		[
			"a standing limit without a rate today",
			{ kind: "MONTHLY", target: 500, noRate: true, spent: 100 },
			{ hero: 500, has: true, left: -100, over: 100 },
		],
	])("%s", (_, x, want) => {
		const got = view(x);
		expect(got).toMatchObject({
			hero: want.hero,
			group: want.hero,
			spending: want.hero,
			has: want.has,
			left: want.left,
			over: want.over > 0,
			notice: want.over,
		});
	});

	it("leaves what an envelope without a limit holds and spent out of the limits' total", () => {
		expect(view({ assigned: 300, spent: 350 }).limits).toEqual({
			limit: 1_000,
			spent: 400,
		});
	});

	it("a target counts from the month it started, a closed month's funding for good", () => {
		const target = { kind: "MONTHLY" as const, target: 500, from: DEC };
		const november = { month: 202611 };
		expect(view({ ...target, spent: 100 }, november)).toMatchObject({
			has: false,
			over: false,
			hero: 600,
		});
		expect(
			view({ assigned: 500, funded: 500, spent: 650 }, november),
		).toMatchObject({ has: true, over: true, hero: 450 });
	});

	it.each(["MONTHLY", "NONE"] as const)(
		"a month that ran on income keeps its overspending: %s, 300 assigned, 400 spent",
		(kind) => {
			expect(
				view(
					{ kind, assigned: 300, spent: 400 },
					{ month: 202611, onIncome: true },
				),
			).toMatchObject({
				has: true,
				over: true,
				left: -100,
				notice: 100,
				hero: 500,
			});
		},
	);

	it("in such a month spending with no money behind it was over too", () => {
		expect(
			view({ kind: "MONTHLY", spent: 80 }, { month: 202611, onIncome: true }),
		).toMatchObject({ has: false, over: true, notice: 80, hero: 600 });
	});

	it("is a rule of Limits books: in Flex nobody has a limit, and 30 over is over", () => {
		const flex = view(
			{ kind: "MONTHLY", funded: 500, spent: 30 },
			{ style: "FLEX" },
		);
		expect(flex).toMatchObject({ has: false, over: true, notice: 30 });
	});
});
