import "../../../test/harness";
import {
	leftToSpendDto,
	verdictDto,
} from "@retrospend/domain/envelope/month-dto";
import { leftToSpend } from "@retrospend/domain/envelope/pace";
import { verdict } from "@retrospend/domain/envelope/verdict";
import { ProgressBar } from "@/ui/ProgressBar";
import { mount } from "../../../test/harness";
import { BudgetCard } from "./BudgetCard";
import { type Glance, notPlannedOf } from "./source";

jest.mock("expo-router", () => ({ router: { navigate: () => undefined } }));

// Home's budget card over the server's own verdicts: its label and its amount
// have to be about the same figure, in every style.

const money = (minor: number) => ({ minor, currency: "ARS" });

interface Month {
	style: Parameters<typeof verdict>[0]["style"];
	toAssign?: number;
	/** What is left in the one Spending envelope; negative is overspent. */
	left?: number;
	/** A second envelope's overspending, hidden by what the first has left. */
	over?: number;
	week?: number;
	limits?: number;
}

/** One month as the server would send it, out of the domain's own functions. */
function glanceOf(m: Month): Glance {
	const envelope = (left: number) => ({
		groupRole: "SPENDING" as const,
		carryIn: 0,
		assigned: Math.max(left, 0),
		activity: Math.min(left, 0),
		left,
		wealth: 0,
		tracksOnly: false,
	});
	const lts = leftToSpend({
		envelopes: [envelope(m.left ?? 0), ...(m.over ? [envelope(-m.over)] : [])],
		toAssign: m.toAssign ?? 0,
		billNeeds: [],
		month: { from: "2026-10-01", to: "2026-10-31" },
		today: "2026-10-22",
	});
	const v = verdict({
		style: m.style,
		month: 202610,
		toAssign: m.toAssign ?? 0,
		leftToSpend: lts,
		overspent: m.over ? [{ id: "a", over: m.over }] : [],
		week:
			m.week === undefined
				? null
				: {
						left: m.week,
						perDay: 0,
						daysLeftInWeek: 3,
						resetsOn: "2026-10-26",
					},
		limits:
			m.limits === undefined
				? null
				: {
						left: m.limits,
						limit: 5000000,
						spent: 5000000 - m.limits,
						aheadOfPace: false,
					},
	});
	return {
		period: { from: "2026-10-01", to: "2026-10-31", days: 31, day: 22 },
		budget: {
			state: "ready",
			verdict: verdictDto(v, money, false),
			leftToSpend: leftToSpendDto(lts, money),
			notPlannedYet: {
				id: "budget.notPlannedYet",
				value: money(m.toAssign ?? 0),
			},
		},
	} as unknown as Glance;
}

async function said(month: Month): Promise<string> {
	const tree = await mount(<BudgetCard glance={glanceOf(month)} />);
	const card = tree.root.findAll(
		(n) => n.props.accessibilityRole === "button",
	)[0];
	// Money reads with non-breaking spaces.
	return String(card?.props.accessibilityLabel).replace(/\s/g, " ");
}

it.each<[string, Month, string]>([
	// Every dollar with an overspent envelope: not "To assign".
	[
		"every dollar, envelope over",
		{
			style: "EVERY_DOLLAR",
			toAssign: 181340000,
			left: 2000000,
			over: 1209900,
		},
		"Over plan this month, ARS 12,099",
	],
	[
		"every dollar, given out too much",
		{ style: "EVERY_DOLLAR", toAssign: -50000, left: 900000 },
		"To assign, -ARS 500",
	],
	// What is over comes first, as on the web; the tile keeps To assign.
	[
		"every dollar, given out too much and over",
		{ style: "EVERY_DOLLAR", toAssign: -50000, left: 2000000, over: 1209900 },
		"Over plan this month, ARS 12,099",
	],
	[
		"flex, envelope over",
		{ style: "FLEX", left: 2000000, over: 1209900 },
		"Over plan this month, ARS 12,099",
	],
	[
		"flex, over in all",
		{ style: "FLEX", left: -192000 },
		"Over plan this month, ARS 1,920",
	],
	[
		"save first, envelope over",
		{ style: "SAVE_FIRST", left: 2000000, over: 1209900 },
		"Over plan this month, ARS 12,099",
	],
	[
		"save first, over in all",
		{ style: "SAVE_FIRST", left: -192000 },
		"Over plan this month, ARS 1,920",
	],
	[
		"weekly, envelope over",
		{ style: "WEEKLY", week: 40000, left: 2000000, over: 1209900 },
		"Over plan this month, ARS 12,099",
	],
	[
		"limits, one limit over",
		{ style: "LIMITS", limits: 300000, left: 2000000, over: 1209900 },
		"Over plan this month, ARS 12,099",
	],
	[
		"limits, over in all",
		{ style: "LIMITS", limits: -192000 },
		"Over your limits, ARS 1,920",
	],
	[
		"flex, one envelope over more than all that is left",
		{ style: "FLEX", left: 900000, over: 1209900 },
		"Over plan this month, ARS 12,099",
	],
	// Planned too much with nothing overspent is not "over plan".
	[
		"flex, planned too much",
		{ style: "FLEX", toAssign: -1000000, left: 900000 },
		"Left to spend in October, -ARS 1,000, ARS 0 a day for 10 days",
	],
	[
		"save first, planned too much",
		{ style: "SAVE_FIRST", toAssign: -1000000, left: 900000 },
		"Left to spend in October, -ARS 1,000, ARS 0 a day for 10 days",
	],
	// To assign is hidden in a Limits book: it never makes the month over.
	[
		"limits, nothing over",
		{ style: "LIMITS", limits: 310000, toAssign: -5000000 },
		"Left in your limits, ARS 3,100, left, ARS 310 a day for 10 days",
	],
])("%s", async (_, month, expected) => {
	expect(await said(month)).toBe(expected);
});

// The bar and "faster" are the limits', the pool the figure is out of; the
// Spending group of this month is all spent and says nothing of them.
it("draws a Limits book's bar from the limits", async () => {
	const glance = glanceOf({ style: "LIMITS", limits: 3750000, left: -100 });
	const tree = await mount(<BudgetCard glance={glance} />);
	const bar = tree.root.findAll((n) => n.type === ProgressBar)[0];
	// 12,500 of 50,000 spent.
	expect(bar?.props.percent).toBe(25);
});

it.each([
	["given out too much and over", 2000000, 1209900, -50000],
	["only given out too much", 2000000, 0, null],
])("To assign below zero, %s: the tile", (_, left, over, shown) => {
	const glance = glanceOf({
		style: "EVERY_DOLLAR",
		toAssign: -50000,
		left,
		over,
	});
	expect(notPlannedOf(glance)?.amount.minor ?? null).toBe(shown);
});
