/**
 * One budget month as the Budget page, Home and /api/v1 read it (build plan
 * 02 §5.2 getMonth): rows, group totals, To assign with its terms, Left to
 * spend, Left this week and the verdict. Pure: it shapes an engine pass and
 * the book's settings into the contract DTO, so every number on the page is
 * one of these sums (B2) and none is computed on a client (R9).
 */
import { addMonths } from "./calendar";
import type {
	EnvelopeGroupDto,
	EnvelopeRowDto,
	EnvelopeTargetDto,
	MoneyDto,
	MonthViewDto,
	OwedSummaryDto,
} from "./dto";
import type { BookState, EngineInput, EnvelopeMonth } from "./engine";
import {
	type GroupBase,
	type GroupMemberView,
	groupTargetDto,
} from "./group-view";
import type { GroupTarget } from "./groups";
import { leftToSpendDto, verdictDto } from "./month-dto";
import {
	hasLimit,
	leftToSpendFor,
	limitTotals,
	tracksOnly,
	weekTotals,
} from "./month-totals";
import { budgetMonthOf, type MonthBoundary, monthRange } from "./months";
import {
	type EnvelopeTarget,
	evaluateTarget,
	type TargetResult,
} from "./needs";
import {
	type GroupRole,
	type LeftToSpend,
	weeklyPace,
	weeksOfMonth,
} from "./pace";
import type { PlanFunding } from "./plan-funding";
import type { IsoDate, Minor, MissingRate, MonthKey } from "./types";
import {
	type BudgetStyle,
	poolNameFor,
	type Verdict,
	verdict,
} from "./verdict";

export interface ViewEnvelope {
	id: string;
	name: string;
	icon: string | null;
	color: string | null;
	kind: "MONTHLY" | "BILL" | "SAVINGS" | "NONE";
	groupId: string | null;
	order: number;
	categoryIds: string[];
	archived: boolean;
	/** In the book currency; null without a target. */
	target: EnvelopeTarget | null;
	targetStartMonth: MonthKey | null;
	/** A target set in another currency, as set (D25). */
	foreign: MoneyDto | null;
	/** The foreign target had no rate today: left out, flagged. */
	targetIncomplete: boolean;
	/** A goal's "Only for this goal" Wealth account, valued today in H (B12). */
	dedicatedValue?: Minor | null;
	/** A bill that follows this liability's minimum (SPEC §5.4). */
	liabilityId?: string | null;
}

export interface ViewGroup {
	id: string;
	name: string;
	role: GroupRole;
	order: number;
	/** SPEC §5.9; absent or null: no target. */
	target?: GroupTarget | null;
	mainEnvelopeId?: string | null;
}

export interface ViewBook {
	id: string;
	style: BudgetStyle;
	fundingSource: "INCOME" | "TARGETS";
	currency: string;
	startMonth: MonthKey;
	weekStartDay: number;
	periods: readonly MonthBoundary[];
	defaultEnvelopeId: string;
	/** Switched to Just track; absent reads as not paused. */
	paused?: boolean;
	groups: readonly ViewGroup[];
	envelopes: readonly ViewEnvelope[];
}

export interface MonthViewInput {
	book: ViewBook;
	input: EngineInput;
	state: BookState;
	month: MonthKey;
	today: IsoDate;
	missingRates: readonly MissingRate[];
	/** What the month's plan funding gave each envelope; null for a month that did not run as Limits (plan-funding.ts). */
	planFunding: PlanFunding | null;
	/** Rows valued at the nearest rate ("≈"). */
	approximateRows?: number;
	/** The Owed line (owed.ts); nothing owed when omitted. */
	owed?: OwedSummaryDto;
	/** The base for % group targets (group-view.ts); none when omitted. */
	groupBase?: GroupBase | null;
	/** What the budget started with (starting-money-in.ts): in To assign, not in Money in. */
	startingMoney?: Minor;
}

/** Your shares in the month: how many found no category (D19) and what waits for your OK (D20). */
function sharesOf(p: MonthViewInput, rows: Row[]) {
	let unresolved = 0;
	for (const a of p.input.activity)
		if (
			a.source === "SHARE" &&
			a.month === p.month &&
			!a.categoryId &&
			!a.envelopeId
		)
			unresolved++;
	return {
		unresolved,
		pending: {
			minor: rows.reduce((t, r) => t + r.m.pending, 0),
			currency: p.book.currency,
		},
	};
}

/** Net spending per envelope by date, for the bill paid-early rule. */
function spendingIndex(p: MonthViewInput) {
	const byEnvelope = new Map<string, Array<{ date: IsoDate; minor: Minor }>>();
	for (const a of p.input.activity) {
		if (!a.date) continue;
		const id = p.state.envelopeOf(a);
		const list = byEnvelope.get(id) ?? [];
		list.push({ date: a.date, minor: a.minor });
		byEnvelope.set(id, list);
	}
	return (id: string, fromExclusive: IsoDate) => {
		let spent = 0;
		for (const r of byEnvelope.get(id) ?? [])
			if (r.date > fromExclusive && r.date <= p.today) spent -= r.minor;
		return Math.max(0, spent);
	};
}

export interface Row {
	env: ViewEnvelope;
	m: EnvelopeMonth;
	target: TargetResult | null;
	week: ReturnType<typeof weeklyPace> | null;
	/** Current or next month: targets apply (closed months show what happened). */
	open: boolean;
}

/** Per envelope, Σ moved to Wealth minus Σ moved back, through the viewed month (goal progress, B12). */
function wealthIndex(p: MonthViewInput) {
	const moved = new Map<string, Minor>();
	for (const a of p.input.activity) {
		if (a.source !== "WEALTH" || a.month > p.month) continue;
		const id = p.state.envelopeOf(a);
		moved.set(id, (moved.get(id) ?? 0) - a.minor);
	}
	return moved;
}

function rowsFor(p: MonthViewInput, c: MonthKey): Row[] {
	const range = monthRange(p.month, p.book.periods);
	const weeks = weeksOfMonth({ ...range, weekStartDay: p.book.weekStartDay });
	const spentSince = spendingIndex(p);
	const moved = wealthIndex(p);
	const monthOf = (d: IsoDate) => budgetMonthOf(d, p.book.periods);
	const s = p.state.month(p.month);
	return p.book.envelopes
		.filter((env) => !env.archived)
		.map((env) => {
			const m = s.envelopes.get(env.id) as EnvelopeMonth;
			const target =
				p.month < c || env.targetIncomplete
					? null
					: evaluateTarget(env.target, env.targetStartMonth, {
							month: p.month,
							monthFrom: range.from,
							today: p.today,
							weeksInMonth: weeks.length,
							carryIn: m.carryIn,
							assigned: m.assigned,
							left: m.left,
							movedToWealth: moved.get(env.id) ?? 0,
							dedicatedValue: env.dedicatedValue ?? null,
							monthOf,
							spentSince: (from) => spentSince(env.id, from),
						});
			const weekly =
				p.month === c &&
				env.target?.kind === "MONTHLY" &&
				env.target.cadence === "WEEK";
			const week = weekly
				? weeklyPace({
						today: p.today,
						month: { ...range, weekStartDay: p.book.weekStartDay },
						left: m.left,
						carryIn: m.carryIn,
						weekly: (env.target as Extract<EnvelopeTarget, { kind: "MONTHLY" }>)
							.amount,
						// Moves to Wealth are not spending (D24).
						spentMonthToDate: -(m.activity - m.wealth),
					})
				: null;
			return { env, m, target, week, open: p.month >= c };
		});
}

/** A row as its group's target reads it (SPEC §5.9). */
function memberOf(r: Row): GroupMemberView {
	return {
		envelopeId: r.env.id,
		order: r.env.order,
		hasTarget: r.env.target !== null,
		assigned: r.m.assigned,
		need: r.target?.need ?? 0,
		// Spent and shares minus refunds; moves to Wealth are not spending.
		spending: -(r.m.activity - r.m.wealth),
	};
}

/** Left below zero that counts as overspending. */
function overBy(r: Row, p: MonthViewInput): Minor {
	return r.m.left < 0 && !tracksOnly(r, p) ? -r.m.left : 0;
}

function statusOf(r: Row, p: MonthViewInput): EnvelopeRowDto["status"] {
	if (overBy(r, p) > 0) return "OVERSPENT";
	if (!r.target && !(r.env.targetIncomplete && r.open)) return "NO_TARGET";
	return (r.target?.need ?? 0) > 0 ? "UNDERFUNDED" : "FUNDED";
}

function targetDto(
	r: Row,
	money: (v: Minor) => MoneyDto,
): EnvelopeTargetDto | null {
	const t = r.env.target;
	if (!r.target && !(r.env.targetIncomplete && r.open)) return null;
	const res = r.target;
	const opt = (v: Minor | null | undefined) => (v == null ? null : money(v));
	return {
		kind:
			t?.kind ??
			(r.env.kind === "BILL"
				? "BILL"
				: r.env.kind === "SAVINGS"
					? "SAVINGS"
					: "MONTHLY"),
		mode: t?.kind === "MONTHLY" ? t.mode : null,
		cadence: t?.kind === "MONTHLY" ? t.cadence : null,
		amount: opt(res?.amount),
		need: money(res?.need ?? 0),
		dueDate: res?.dueDate ?? null,
		monthsLeft: res?.monthsLeft ?? null,
		perMonth: opt(res?.perMonth),
		progress: opt(res?.progress),
		projectedMonth: res?.projectedMonth ?? null,
		totalAtDue: opt(res?.totalAtDue),
		paid: res?.paid ?? false,
		foreign: r.env.foreign,
		incomplete: r.env.targetIncomplete,
		liabilityId: r.env.liabilityId ?? null,
		debtPaid: t?.kind === "BILL" ? (t.debtPaid ?? false) : false,
	};
}

/**
 * How much of what the envelope holds this month it spent, in hundredths of
 * a percent capped at 10000 (the row's bar). What it holds is carried in plus
 * assigned. Null for a savings goal, which fills up instead of being spent.
 */
export function spentBasis(r: Row): number | null {
	if (r.env.kind === "SAVINGS") return null;
	const spent = BigInt(-(r.m.activity - r.m.wealth));
	const held = BigInt(r.m.carryIn + r.m.assigned);
	if (spent <= 0n) return 0;
	if (held <= 0n) return 10_000;
	const share = (spent * 10_000n) / held;
	return Number(share > 10_000n ? 10_000n : share);
}

/**
 * How much of what a group holds (carried in plus assigned) it spent, in
 * hundredths of a percent capped at 10000 (the bar under a folded group).
 * Null when the group holds nothing.
 */
export function groupSpentBasis(held: Minor, spent: Minor): number | null {
	if (held <= 0) return null;
	if (spent <= 0) return 0;
	const share = (BigInt(spent) * 10_000n) / BigInt(held);
	return Number(share > 10_000n ? 10_000n : share);
}

function rowDto(
	r: Row,
	p: MonthViewInput,
	money: (v: Minor) => MoneyDto,
): EnvelopeRowDto {
	return {
		id: r.env.id,
		name: r.env.name,
		icon: r.env.icon,
		color: r.env.color,
		kind: r.env.kind,
		groupId: r.env.groupId,
		isDefault: r.env.id === p.book.defaultEnvelopeId,
		sortOrder: r.env.order,
		categoryIds: r.env.categoryIds,
		carryIn: money(r.m.carryIn),
		assigned: money(r.m.assigned),
		activity: money(r.m.activity),
		// The same spending the group targets read: Wealth moves are not spending.
		spent: money(r.m.wealth - r.m.activity),
		spentBasis: spentBasis(r),
		left: money(r.m.left),
		pending: money(r.m.pending),
		status: statusOf(r, p),
		hasLimit: hasLimit(r, p),
		target: targetDto(r, money),
		leftThisWeek: r.week
			? {
					amount: money(r.week.leftThisWeek),
					perDay: money(r.week.perDay),
					weekIndex: r.week.week.index,
					weeks: r.week.weeks,
					daysLeftInWeek: r.week.daysLeftInWeek,
					resetsOn: r.week.resetsOn,
				}
			: null,
	};
}

function groupsDto(
	rows: Row[],
	p: MonthViewInput,
	money: (v: Minor) => MoneyDto,
): EnvelopeGroupDto[] {
	const known = new Set(p.book.groups.map((g) => g.id));
	const slots = [
		...[...p.book.groups].sort((a, b) => a.order - b.order),
		{ id: null, name: null, role: null, order: Number.MAX_SAFE_INTEGER },
	];
	return slots
		.map((g) => {
			const mine = rows
				.filter((r) =>
					g.id === null
						? r.env.groupId === null || !known.has(r.env.groupId)
						: r.env.groupId === g.id,
				)
				.sort((a, b) => a.env.order - b.env.order);
			const sum = (f: (r: Row) => Minor) =>
				money(mine.reduce((t, r) => t + f(r), 0));
			return {
				id: g.id,
				name: g.name,
				role: g.role,
				sortOrder: g.order === Number.MAX_SAFE_INTEGER ? 9999 : g.order,
				target: groupTargetDto(
					"target" in g ? g : null,
					mine.map((r) => memberOf(r)),
					p.month >= p.state.currentMonth ? (p.groupBase ?? null) : undefined,
					money,
				),
				totals: {
					carryIn: sum((r) => r.m.carryIn),
					assigned: sum((r) => r.m.assigned),
					activity: sum((r) => r.m.activity),
					spent: sum((r) => r.m.wealth - r.m.activity),
					spentBasis: groupSpentBasis(
						mine.reduce((t, r) => t + r.m.carryIn + r.m.assigned, 0),
						mine.reduce((t, r) => t + r.m.wealth - r.m.activity, 0),
					),
					left: sum((r) => r.m.left),
					over: sum((r) => overBy(r, p)),
					limitLeft:
						p.book.style === "LIMITS"
							? sum((r) => (hasLimit(r, p) ? r.m.left : 0))
							: null,
					need: sum((r) => r.target?.need ?? 0),
					count: mine.length,
				},
				envelopes: mine.map((r) => rowDto(r, p, money)),
			};
		})
		.filter((g) => g.id !== null || g.envelopes.length > 0);
}

export interface MonthView {
	dto: MonthViewDto;
	verdict: Verdict;
	leftToSpend: LeftToSpend;
}

/** The getMonth DTO for `p.month` (current month c from the engine, m <= c + 1). */
export function buildMonthView(p: MonthViewInput): MonthView {
	const c = p.state.currentMonth;
	if (p.month > addMonths(c, 1) || p.month < p.book.startMonth)
		throw new RangeError(`month ${p.month} is outside the budget`);
	const money = (minor: Minor): MoneyDto => ({
		minor,
		currency: p.book.currency,
	});
	const range = monthRange(p.month, p.book.periods);
	const rows = rowsFor(p, c);
	const terms = p.state.toAssign(p.month);
	const starting = p.startingMoney ?? 0;
	const lts = leftToSpendFor(rows, p, terms.total);
	const v = verdict({
		style: p.book.style,
		month: p.month,
		toAssign: terms.total,
		leftToSpend: lts,
		overspent: rows
			.filter((r) => overBy(r, p) > 0)
			.map((r) => ({ id: r.env.id, over: overBy(r, p) })),
		week: weekTotals(rows),
		limits: limitTotals(rows, p),
	});
	const incomplete =
		p.missingRates.length > 0 ||
		p.book.envelopes.some((e) => e.targetIncomplete);
	return {
		verdict: v,
		leftToSpend: lts,
		dto: {
			book: {
				id: p.book.id,
				style: p.book.style,
				fundingSource: p.book.fundingSource,
				currency: p.book.currency,
				startMonth: p.book.startMonth,
				weekStartDay: p.book.weekStartDay,
				defaultEnvelopeId: p.book.defaultEnvelopeId,
				paused: p.book.paused ?? false,
			},
			month: {
				key: p.month,
				...range,
				state: p.month < c ? "CLOSED" : p.month === c ? "OPEN" : "NEXT",
			},
			today: p.today,
			toAssign: {
				amount: money(terms.total),
				poolName: poolNameFor(p.book.style),
				terms: {
					// The engine's Money in holds the starting balance: it has its own line.
					moneyIn: money(terms.moneyIn - starting),
					startingMoney: money(starting),
					assigned: money(terms.assigned),
					assignedAhead: money(terms.assignedAhead),
					overspendTaken: money(terms.overspendTaken),
					returned: money(terms.returned),
					splitsNet: money(terms.splitsNet),
				},
			},
			groups: groupsDto(rows, p, money),
			leftToSpend: leftToSpendDto(lts, money),
			verdict: verdictDto(v, money, incomplete),
			owed: p.owed ?? {
				held: money(0),
				pending: money(0),
				people: 0,
				aging: 0,
			},
			shares: sharesOf(p, rows),
			incomplete,
			approximate: (p.approximateRows ?? 0) > 0,
			missingRates: p.missingRates.map(({ currency, rateType, date }) => ({
				currency,
				rateType,
				date,
			})),
		},
	};
}
