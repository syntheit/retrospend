/**
 * What a month closes with (SPEC §5.5 step 3, 02 §2) and the pure rules around
 * a close: per envelope its carry-in, assigned, activity and Left, the
 * leftover rule it closed under and what that rule did, the overspend next
 * month's To assign takes, and what was held for others per person and
 * currency (D9). The server writes it as `month_close.summary`; the engine
 * reads the rules back so a rule changed later applies from the next close
 * only (B7). Also here, so a device can run the same close:
 * - how two summaries compare (a revision means the numbers moved);
 * - the checkpoint a close stores;
 * - the effect of a revision on today's numbers (the recalculation);
 * - whether a Limits month still needs funding, and the PLAN_FUND rows.
 * Pure: no clock, no random ids, no storage. The caller passes ids and times.
 */

import type { LoadedBook } from "./book-source";
import {
	checkpointAt,
	type StoredCheckpoint,
	toEngineCheckpoint,
} from "./checkpoint";
import {
	type BookState,
	computeBook,
	type EngineInput,
	type LeftoverRule,
	ruleAtClose,
	sumLeft,
} from "./engine";
import { approximateThrough, missingThrough } from "./load-state";
import { type ReplayEvent, replaySplits } from "./splits-replay";
import type { MonthKey } from "./types";

/**
 * The shape of `month_close.summary`. Its owner is `monthCloseSummarySchema`
 * in @retrospend/api-contract (the domain does not depend on it); a test on
 * the server holds the two types mutually assignable. A type alias, not an
 * interface, so Prisma accepts it as JSON.
 */
export type MonthCloseSummary = {
	month: MonthKey;
	currency: string;
	moneyIn: number;
	assigned: number;
	overspent: number;
	returned: number;
	/** Held for others at the end of the month, per person and currency (D9). */
	held: Array<{
		counterparty: string;
		currency: string;
		native: number;
		held: number;
	}>;
	envelopes: Array<{
		id: string;
		carryIn: number;
		assigned: number;
		activity: number;
		left: number;
		/** The rule it closed under (B7: a later change applies from the next close). */
		rule: LeftoverRule;
		sweepToId: string | null;
		carried: number;
		returned: number;
		swept: number;
		/** max(0, -Left): taken from next month's To assign (D4). */
		overspent: number;
	}>;
	/** Category to envelope routing the month closed with (absent on older closes). */
	links?: Record<string, string>;
	/** Project to envelope (null: by category) its shares counted in (absent on older closes). */
	projects?: Record<string, string | null>;
};

/** What a revision after the late window did to today's numbers (C16). */
export type Recalc = {
	changeId: string;
	at: string;
	/** The earliest closed month the change reached. */
	earliestMonth: number;
	toAssign: number;
	envelopes: Array<{ id: string; delta: number }>;
};

export interface CloseInput {
	input: EngineInput;
	state: BookState;
	month: MonthKey;
	currency: string;
	/** Every splits replay event; the ones up to `month` give what was held then. */
	events: readonly ReplayEvent[];
	/** Where each project with a share in the month counts (closed-projects.ts), when the caller knows. */
	projects?: Record<string, string | null>;
}

export function heldAt(events: readonly ReplayEvent[], month: MonthKey) {
	return replaySplits(events.filter((e) => e.month <= month))
		.balances.filter((b) => b.native > 0)
		.map((b) => ({
			counterparty: b.counterparty,
			currency: b.currency,
			native: b.native,
			held: b.basis,
		}));
}

export function closeSummary(p: CloseInput): MonthCloseSummary {
	const s = p.state.month(p.month);
	const snapshot = p.input.closedRules?.get(p.month);
	const envelopes = p.input.envelopes.map((e) => {
		const m = s.envelopes.get(e.id);
		const left = m?.left ?? 0;
		const pos = Math.max(0, left);
		const { rule, sweepToId } = snapshot?.get(e.id) ?? ruleAtClose(e);
		return {
			id: e.id,
			carryIn: m?.carryIn ?? 0,
			assigned: m?.assigned ?? 0,
			activity: m?.activity ?? 0,
			left,
			rule,
			sweepToId: rule === "SWEEP" ? sweepToId : null,
			carried: rule === "CARRY" ? pos : 0,
			returned: rule === "RETURN" ? pos : 0,
			swept: rule === "SWEEP" ? pos : 0,
			overspent: Math.max(0, -left),
		};
	});
	return {
		month: p.month,
		currency: p.currency,
		moneyIn: s.totals.moneyIn,
		assigned: s.totals.assigned,
		overspent: s.totals.overspent,
		returned: s.totals.returned,
		held: heldAt(p.events, p.month),
		envelopes,
		links: linksAt(p.input, p.month),
		...(p.projects && { projects: p.projects }),
	};
}

/** The routing a month closes with: the one it already closed with, else today's links. */
function linksAt(input: EngineInput, month: MonthKey): Record<string, string> {
	const kept = input.closedLinks?.get(month);
	if (kept) return Object.fromEntries(kept);
	const out: Record<string, string> = {};
	for (const e of input.envelopes) for (const c of e.categoryIds) out[c] = e.id;
	return out;
}

/** True when two summaries of one month differ in any amount or rule. */
export function summaryDiffers(
	a: MonthCloseSummary,
	b: MonthCloseSummary,
): boolean {
	return summaryKey(a) !== summaryKey(b);
}

function summaryKey(s: MonthCloseSummary): string {
	const envelopes = s.envelopes
		.filter(
			(e) =>
				e.carryIn !== 0 || e.assigned !== 0 || e.activity !== 0 || e.left !== 0,
		)
		.map(
			(e) =>
				`${e.id}:${e.carryIn}:${e.assigned}:${e.activity}:${e.left}:${e.carried}:${e.returned}:${e.swept}:${e.overspent}:${e.sweepToId ?? ""}`,
		)
		.sort();
	const held = s.held
		.map((h) => `${h.counterparty}:${h.currency}:${h.native}:${h.held}`)
		.sort();
	return [
		s.moneyIn,
		s.assigned,
		s.overspent,
		s.returned,
		envelopes.join(","),
		held.join(","),
	].join("|");
}

/**
 * The checkpoint a close stores for `month`: the state at its end with the
 * missing and approximate rows of months up to it (R14) and the fingerprint
 * of the fully loaded rows. The loader feeds `loaded`; a pass that started at
 * a checkpoint keeps what that one carried (`checkpointAt` is the one writer,
 * as for a device's cache).
 */
export function closeCheckpoint(
	loaded: Pick<
		LoadedBook,
		"missingRates" | "approximate" | "periods" | "prints" | "checkpoint"
	>,
	state: BookState,
	month: MonthKey,
): StoredCheckpoint {
	return checkpointAt(state, month, {
		startedFrom: loaded.checkpoint,
		missingRates: missingThrough(loaded, month),
		approximate: approximateThrough(loaded, month),
		print: loaded.prints.get(month) ?? "",
	});
}

/** Today's Left per envelope and To assign, from a given state. */
function today(state: BookState) {
	const c = state.currentMonth;
	const left = new Map<string, number>();
	for (const [id, r] of state.month(c).envelopes) left.set(id, r.left);
	return { left, toAssign: state.toAssign(c).total, total: sumLeft(state, c) };
}

/**
 * The effect on today's numbers of what changed before the stale checkpoint:
 * "today before the change" is the stale checkpoint run forward over today's
 * rows, so the difference is what the closed months changed. Null when there
 * is no stale checkpoint or it already is the current month's. `changeId`
 * and `at` are the caller's (a fresh id and the time of the change).
 */
export function effectToday(p: {
	input: EngineInput;
	state: BookState;
	stale: StoredCheckpoint | null;
	earliestMonth: MonthKey;
	changeId: string;
	at: string;
}): Recalc | null {
	if (!p.stale || p.stale.month >= p.input.currentMonth) return null;
	const before = today(
		computeBook({ ...p.input, checkpoint: toEngineCheckpoint(p.stale) }),
	);
	const after = today(p.state);
	const envelopes = [...after.left]
		.map(([id, v]) => ({ id, delta: v - (before.left.get(id) ?? 0) }))
		.filter((e) => e.delta !== 0);
	return {
		changeId: p.changeId,
		at: p.at,
		earliestMonth: p.earliestMonth,
		toAssign: after.toAssign - before.toAssign,
		envelopes,
	};
}

/**
 * The rows that say a month is funded: its plan funding, and what the move
 * from the old app gave pegged budgets in their first month (MIGRATION).
 */
export const MONTH_FUNDING_KINDS = ["PLAN_FUND", "MIGRATION"] as const;

/**
 * Whether a Limits month still needs its PLAN_FUND batch: only a Limits book
 * (funding source TARGETS) funds, a switch to Limits funds from the next
 * month on (SPEC §4.4), and a month that has any funding row is funded
 * (mid-month included). `funded` is how many rows of MONTH_FUNDING_KINDS the
 * current month already has, read by the caller.
 */
export function needsFunding(
	book: {
		fundingSource: "INCOME" | "TARGETS";
		planFundFrom: MonthKey | null;
		current: MonthKey;
	},
	funded: number,
): boolean {
	if (book.fundingSource !== "TARGETS") return false;
	if (book.planFundFrom !== null && book.current < book.planFundFrom)
		return false;
	return funded === 0;
}

/** One PLAN_FUND movement row: money to an envelope from nowhere (To assign is not touched). */
export interface PlanFundRow {
	kind: "PLAN_FUND";
	fromEnvelopeId: null;
	toEnvelopeId: string;
	minor: number;
}

/**
 * The rows a Limits month opens with: each envelope whose target needs
 * something gets its need, in the month view's order. Ids, the batch and the
 * month are the caller's.
 */
export function planFundRows(
	groups: ReadonlyArray<{
		envelopes: ReadonlyArray<{
			id: string;
			target: { need: { minor: number } } | null;
		}>;
	}>,
): PlanFundRow[] {
	return groups
		.flatMap((g) => g.envelopes)
		.filter((e) => (e.target?.need.minor ?? 0) > 0)
		.map((e) => ({
			kind: "PLAN_FUND" as const,
			fromEnvelopeId: null,
			toEnvelopeId: e.id,
			minor: e.target?.need.minor ?? 0,
		}));
}
