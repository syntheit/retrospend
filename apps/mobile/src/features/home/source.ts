import type { RetrospendClient } from "@retrospend/api-client";
import type { Money } from "@retrospend/domain/money-minor";
import type { DeviceReads } from "@/data/device-engine";
import type { ActivityPage } from "@/features/activity/source";
import {
	type VerdictLine,
	verdictIsOver,
	verdictLabel,
} from "@/features/budget/verdict";
import { approxSides } from "@/features/people/groups";
import type { CacheKey } from "@/features/read/loadCached";
import type { NeedsYouList } from "./needs";

export type Glance = Awaited<ReturnType<RetrospendClient["figures"]["glance"]>>;

export interface HomeData {
	glance: Glance;
	needs: NeedsYouList;
	/** The newest few entries, for Recent. */
	recent: ActivityPage;
	/** Which owed totals are converted at reference rates (shown with "≈"). */
	approx: { owedToYou: boolean; youOwe: boolean };
	/** The people who owe you, in the server's order, for the faces on Owed to you. */
	owers: { key: string; name: string; imageUrl: string | null }[];
}

export const HOME_CACHE: CacheKey = { name: "home", schema: 3 };
// Per-phone choice, kept across builds (STICKY_CACHE_NAMES in data/cache.ts).
export const SNOOZE_CACHE: CacheKey = { name: "home.later", schema: 1 };
export const RECENT_COUNT = 5;

export function fetchHome(api: RetrospendClient, device?: DeviceReads | null) {
	return async (): Promise<HomeData> => {
		const [glance, needs, recent, people] = await Promise.all([
			api.figures.glance(),
			api["needs-you"].list(),
			api.expenses.list({ limit: RECENT_COUNT }),
			api.people.list(),
		]);
		// The device's figures are only checked against the server's, in the
		// background: the screen shows the server's numbers (AGENTS 6.1).
		if (device) void device.compare("home");
		return {
			glance,
			needs,
			recent,
			approx: approxSides(people.people, people.home),
			owers: people.people
				.filter((p) => p.group === "owed")
				.map(({ person: { key, name, imageUrl } }) => ({
					key,
					name,
					imageUrl,
				})),
		};
	};
}

/**
 * The one big number, as the web glance leads: what was spent this period,
 * with how it compares to last month by this day. Budget status is its own
 * part (`budgetStatusOf`). All are the server's figures.
 */
export interface Spent {
	/** Null when a rate is missing: Home says so, never a guess. */
	amount: Money | null;
	lastToDate: Money | null;
	/** The server's pace verdict against last month by this day; null while there is no pace. */
	fasterThanLast: boolean | null;
	/** A day in last month, for naming it. */
	lastMonth: string;
}

export function spentOf(glance: Glance): Spent {
	return {
		amount: glance.spent.value,
		lastToDate: glance.spentLastToDate.value,
		fasterThanLast: glance.pace.fasterThanLast,
		lastMonth: glance.lastPeriod.from,
	};
}

/** The budget part's status: what is left to spend, or a figure that is over. */
export type BudgetStatus =
	| {
			kind: "left";
			amount: Money;
			perDay: Money;
			daysLeft: number;
			spent: Money;
	  }
	| {
			kind: "over";
			amount: Money;
			/**
			 * The verdict's label for its own figure. Null where only the month's
			 * spending is over: "Over plan this month", as the web's Home says it.
			 */
			label: VerdictLine | null;
			/** "never" where the label says over, "auto" where the sign has to (To assign). */
			sign: "never" | "auto";
	  };

/** Null without a ready budget (none set, paused, or a rate missing). */
export function budgetStatusOf(glance: Glance): BudgetStatus | null {
	const budget = glance.budget;
	if (budget?.state !== "ready") return null;
	const { leftToSpend, verdict } = budget;
	const limits = verdict.style === "LIMITS";
	const worded = (sign: "never" | "auto"): BudgetStatus => ({
		kind: "over",
		amount: verdict.lead.amount,
		label: verdictLabel(verdict, verdict.style === "SAVE_FIRST"),
		sign,
	});
	const overPlan = (amount: Money): BudgetStatus => ({
		kind: "over",
		amount,
		label: null,
		sign: "never",
	});
	// Given out too much: the web's Home shows this as its To assign row, signed.
	if (verdict.state === "OVER_ASSIGNED") return worded("auto");
	// The web glance's line: the month's overspending, the limits' in a Limits book.
	const over = limits ? verdict.over : leftToSpend.over;
	if (over.minor > 0) return overPlan(over);
	if (verdictIsOver(verdict)) return worded("never");
	// A Limits book reads its limits, not Left to spend, which takes the hidden
	// To assign off.
	if (limits) {
		return {
			kind: "left",
			amount: verdict.lead.amount,
			perDay: verdict.perDay,
			daysLeft: verdict.daysLeft,
			spent: leftToSpend.spent,
		};
	}
	// Left to spend is never shown below zero.
	if (leftToSpend.left.minor < 0) {
		return overPlan({
			minor: -leftToSpend.left.minor,
			currency: leftToSpend.left.currency,
		});
	}
	return {
		kind: "left",
		amount: leftToSpend.left,
		perDay: leftToSpend.perDay,
		daysLeft: leftToSpend.daysLeft,
		spent: leftToSpend.spent,
	};
}

/**
 * Money that has no job yet, when there is some: the amount and what the
 * plan calls it ("Not planned yet", or "To assign" in a plan that says so).
 * Zero, a negative (planned more than there is, which the verdict words) and
 * a missing rate are all nothing to show.
 */
export function notPlannedOf(glance: Glance): {
	amount: Money;
	pool: "NOT_PLANNED_YET" | "TO_ASSIGN";
} | null {
	const budget = glance.budget;
	if (budget?.state !== "ready") return null;
	const amount = budget.notPlannedYet.value;
	if (!amount || amount.minor <= 0) return null;
	return { amount, pool: budget.verdict.poolName };
}
