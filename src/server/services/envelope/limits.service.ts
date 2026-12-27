/**
 * Limits (SPEC §5.6, owner Q1, A2): a plan-funded book. Each month opens
 * with a PLAN_FUND batch (month-close.service.ts); this file holds the rest:
 *
 * - recentSpending: what each category spent over the last 3 full months,
 *   valued in the book currency, for the Limits setup proposal;
 * - setLimit: editing a limit during the month ("Only this month" or "From
 *   now on") writes the PLAN_FUND delta that makes what the envelope is
 *   assigned the limit typed, whatever was moved in or out. "From now on"
 *   also stores the new limit as the envelope's "Set aside" target, so next
 *   month funds it. A lower limit can leave the envelope negative (B5:
 *   PLAN_FUND never blocks).
 */

import {
	addMonths,
	calendarMonthOf,
} from "@retrospend/domain/envelope/calendar";
import { computeBook } from "@retrospend/domain/envelope/engine";
import { EnvelopeError } from "@retrospend/domain/envelope/errors";
import { buildMonthView } from "@retrospend/domain/envelope/month-view";
import { isoDateIn } from "@retrospend/domain/envelope/months";
import {
	checkEnvelope,
	checkMonth,
} from "@retrospend/domain/envelope/movement";
import { leftoverDefault } from "@retrospend/domain/envelope/target-columns";
import type { Minor, MissingRate } from "@retrospend/domain/envelope/types";
import { fromMinor } from "@retrospend/domain/envelope/units";
import {
	convertToBookOrThrow,
	valueRow,
} from "@retrospend/domain/envelope/valuation";
import { z } from "zod";
import { leftoverRuleSchema } from "~/lib/schemas/envelope";
import type {
	RevertLimitInput,
	RevertLimitResult,
	SetLimitInput,
	SetLimitResult,
} from "~/lib/schemas/envelope-book";
import {
	setLimitInputSchema,
	targetSnapshotSchema,
} from "~/lib/schemas/envelope-book";
import { Prisma } from "~prisma";
import { budgetSpendingWhere } from "../spending";
import { userTimeZone } from "../user-time-zone";
import { begin } from "./crud-shared";
import {
	assertOwnTarget,
	fundDelta,
	planFundingIn,
	restoreData,
	snapshotOf,
} from "./limit-target";
import { forgetMonthViews } from "./month-read";
import { insert, replay, result, takeBackRows } from "./movement.service";
import { type Snapshot, snapshot } from "./movement-state";
import { currentRateType, loadRateBook } from "./rate-book";

type Tx = Prisma.TransactionClient;

/**
 * envelope.limitUndo: the target before the last limit edit, the leftover
 * rule when the edit changed it (else null), that edit's month and scope, and
 * its row (null when it moved nothing). A style switch clears it.
 */
export const limitUndoSchema = z.object({
	previousTarget: targetSnapshotSchema,
	leftover: z
		.object({ rule: leftoverRuleSchema, sweepToId: z.string().nullable() })
		.nullable(),
	month: z.number().int(),
	scope: setLimitInputSchema.shape.scope,
	movementId: z.string().nullable(),
});

const firstOf = (month: number) =>
	`${Math.floor(month / 100)}-${String(month % 100).padStart(2, "0")}-01`;

export interface SpendRange {
	gte: Date;
	lte: Date;
}

/**
 * Spending per category inside `range`, valued in `currency` minor units at
 * the nearest rate of `rateType` (else official). A row with no rate is left
 * out and listed, never valued at 1. `uncategorized` also counts rows with no
 * category, under the key null.
 */
export async function spendingByCategory(
	tx: Tx,
	currency: string,
	rateType: string,
	range: SpendRange,
	opts: { userId: string; uncategorized?: boolean },
): Promise<{ spent: Map<string | null, number>; missingRates: MissingRate[] }> {
	const rows = await tx.expense.findMany({
		where: {
			...budgetSpendingWhere(opts.userId, range),
			...(opts.uncategorized ? {} : { categoryId: { not: null } }),
		},
		select: {
			id: true,
			amount: true,
			currency: true,
			amountInUSD: true,
			date: true,
			categoryId: true,
		},
	});
	const rates = await loadRateBook(tx, {
		bookCurrency: currency,
		rateTypes: [rateType, "official"],
		since: range.gte.toISOString().slice(0, 10),
	});
	const spent = new Map<string | null, number>();
	const missingRates: MissingRate[] = [];
	for (const r of rows) {
		const date = r.date.toISOString().slice(0, 10);
		const v = valueRow(
			{
				id: r.id,
				amount: r.amount.toString(),
				currency: r.currency,
				date,
				month: calendarMonthOf(date),
				amountInUSD: r.amountInUSD.toString(),
			},
			{
				bookCurrency: currency,
				periods: [],
				defaultRateType: rateType,
				usdRate: rates.lookup,
			},
		);
		if (!v.ok) {
			missingRates.push(v.missing);
			continue;
		}
		spent.set(r.categoryId, (spent.get(r.categoryId) ?? 0) + v.minor);
	}
	return { spent, missingRates };
}

/** Spending per category over the last 3 full calendar months, in `currency` minor units. */
export async function recentSpending(
	tx: Tx,
	userId: string,
	currency: string,
	rateType: string,
	now: Date,
): Promise<{ spent: Map<string, number>; missingRates: MissingRate[] }> {
	const zone = await userTimeZone(tx, userId);
	const thisMonth = calendarMonthOf(isoDateIn(now, zone));
	const from = firstOf(addMonths(thisMonth, -3));
	const { spent, missingRates } = await spendingByCategory(
		tx,
		currency,
		rateType,
		{
			gte: new Date(`${from}T00:00:00Z`),
			lte: new Date(new Date(`${firstOf(thisMonth)}T00:00:00Z`).getTime() - 1),
		},
		{ userId },
	);
	// Rows without a category were left out of the query.
	return { spent: spent as Map<string, number>, missingRates };
}

/** The Limits envelope a limit edit acts on, under the book lock. */
async function limitEnvelope(
	tx: Tx,
	userId: string,
	envelopeId: string,
	now: Date,
) {
	// Finished months close and this month is plan funded first (B7); the limit then moves this month from there.
	const s = await begin(tx, userId, now);
	if (s.loaded.book.fundingSource !== "TARGETS")
		throw new EnvelopeError("INVALID", "limits belong to a Limits budget");
	checkEnvelope(envelopeId, s);
	const env = s.loaded.row.envelopes.find((e) => e.id === envelopeId);
	if (!env || (env.kind !== "MONTHLY" && env.kind !== "NONE"))
		throw new EnvelopeError(
			"INVALID",
			"bills and goals keep their own targets",
		);
	const funding = await planFundingIn(tx, {
		bookId: s.loaded.row.id,
		month: s.current,
		currency: s.loaded.book.currency,
	});
	return { s, env, funded: funding.get(envelopeId) ?? 0 };
}

/** A limit typed in another currency, in the book currency at today's rate (D25); no rate refuses. */
async function inBook(
	tx: Tx,
	s: Awaited<ReturnType<typeof limitEnvelope>>["s"],
	amountMinor: number,
	currency: string,
) {
	const H = s.loaded.book.currency;
	if (currency === H) return amountMinor;
	const rates = await loadRateBook(tx, {
		bookCurrency: H,
		rateTypes: [currentRateType(s.loaded), "official"],
		since: "1970-01-01",
		extraCurrencies: [currency],
	});
	return convertToBookOrThrow(
		fromMinor(amountMinor, currency).toString(),
		currency,
		{ date: s.loaded.today, month: s.current, foreignRateType: "official" },
		{ ...s.loaded.valuation, usdRate: rates.lookup },
	);
}

/**
 * What a limit of `to` adds to or takes from this month's plan funding: the
 * envelope is then assigned exactly `to`. Without a target only the funding
 * says that there is a limit (plan-funding.ts), so 0 takes the funding back
 * and leaves what was moved in, and an amount the envelope already holds from
 * elsewhere cannot be a limit for this month only.
 */
function limitDelta(p: {
	to: Minor;
	assigned: Minor;
	funded: Minor;
	/** It keeps a target after the edit. */
	standing: boolean;
}): Minor {
	if (p.standing) return p.to - p.assigned;
	if (p.to === 0) return -p.funded;
	const delta = p.to - p.assigned;
	if (p.funded + delta === 0)
		throw new EnvelopeError(
			"INVALID",
			"it holds that much without a limit: set it from now on",
		);
	return delta;
}

export async function setLimit(
	tx: Tx,
	userId: string,
	input: SetLimitInput,
	now: Date,
): Promise<SetLimitResult> {
	const { s, env, funded } = await limitEnvelope(
		tx,
		userId,
		input.envelopeId,
		now,
	);
	const H = s.loaded.book.currency;
	const currency = input.currency ?? H;
	const toBook = await inBook(tx, s, input.amountMinor, currency);
	const previousTarget = snapshotOf(env);
	const assigned = s.assigned(env.id, s.current);
	const base = {
		envelopeId: env.id,
		limit: { minor: input.amountMinor, currency },
		limitInBook: { minor: toBook, currency: H },
		scope: input.scope,
		previousTarget,
	};
	// A retry returns what the first call wrote (the target is already stored).
	const retry = await replay(tx, userId, now, s, { id: input.id }, (stored) =>
		stored.every(
			(r) =>
				r.kind === "PLAN_FUND" &&
				(r.toEnvelopeId === env.id || r.fromEnvelopeId === env.id),
		),
	);
	if (retry) {
		const signed = retry.movements.reduce(
			(t, m) => t + (m.to === env.id ? m.amount.minor : -m.amount.minor),
			0,
		);
		return {
			...retry,
			...base,
			previous: { minor: assigned - signed, currency: H },
		};
	}
	const rows = fundDelta({
		id: input.id,
		envelopeId: env.id,
		month: s.current,
		delta: limitDelta({
			to: toBook,
			assigned,
			funded,
			standing: input.scope === "FROM_NOW_ON" || env.targetAmount !== null,
		}),
	});
	if (rows.length === 0 && input.scope === "THIS_MONTH")
		throw new EnvelopeError("INVALID", "that is the limit already");
	const wasNone = env.kind === "NONE";
	const target =
		input.scope === "FROM_NOW_ON"
			? {
					kind: "MONTHLY" as const,
					targetAmount: new Prisma.Decimal(
						fromMinor(input.amountMinor, currency).toString(),
					),
					// The currency typed stays, converted each month (owner, D25).
					targetCurrency: currency === H ? null : currency,
					targetMode: "SET_ASIDE" as const,
					targetCadence: "MONTH" as const,
					targetStartMonth: env.targetStartMonth ?? s.current,
				}
			: {};
	await tx.envelope.update({
		where: { id: env.id },
		data: {
			// A limit makes it Monthly, so its leftovers follow the style's rule, as in setTarget.
			...(wasNone
				? {
						kind: "MONTHLY" as const,
						leftoverRule: leftoverDefault(s.loaded.row.style),
						leftoverSweepToId: null,
					}
				: {}),
			...target,
			// What the undo (revertLimit) puts back, kept server side.
			limitUndo: {
				previousTarget,
				leftover: wasNone
					? { rule: env.leftoverRule, sweepToId: env.leftoverSweepToId }
					: null,
				month: s.current,
				scope: input.scope,
				movementId: rows[0]?.id ?? null,
			},
		},
	});
	await insert(tx, s, userId, rows);
	forgetMonthViews(tx);
	const moved = await result(
		tx,
		userId,
		now,
		s,
		rows.map((r) => r.id),
	);
	return { ...moved, ...base, previous: { minor: assigned, currency: H } };
}

/**
 * What a target gives the envelope when this month opens: its need before
 * anything was assigned or moved, as planFund asks it. 0 without a target.
 */
function plannedFunding(s: Snapshot, envelopeId: string): Minor {
	const { book, input, today, missingRates } = s.loaded;
	const month = s.current;
	const opening = {
		...input,
		movements: input.movements.filter(
			(m) =>
				m.month !== month || (m.from !== envelopeId && m.to !== envelopeId),
		),
	};
	const { dto } = buildMonthView({
		book,
		input: opening,
		state: computeBook(opening, month),
		month,
		today,
		missingRates,
		// Only the need is read below, never a limit.
		planFunding: new Map(),
	});
	const row = dto.groups
		.flatMap((g) => g.envelopes)
		.find((e) => e.id === envelopeId);
	return row?.target?.need.minor ?? 0;
}

/**
 * The undo of a limit edit: the target, kind and leftover rule as they were,
 * and the edit's own row taken back. "From now on" can also be undone in a later month, whose
 * funding then goes to what the target that is back plans for it.
 */
export async function revertLimit(
	tx: Tx,
	userId: string,
	input: RevertLimitInput,
	now: Date,
): Promise<RevertLimitResult> {
	const { s, env, funded } = await limitEnvelope(
		tx,
		userId,
		input.envelopeId,
		now,
	);
	// What the last edit changed, as the server stored it (never the client's copy).
	const undo = limitUndoSchema.safeParse(env.limitUndo);
	if (!undo.success)
		throw new EnvelopeError("INVALID", "there is no limit change to undo");
	const { previousTarget, leftover, month, scope, movementId } = undo.data;
	if (scope === "THIS_MONTH") checkMonth(month, s);
	await assertOwnTarget(tx, previousTarget);
	await tx.envelope.update({
		where: { id: env.id },
		data: {
			...restoreData(previousTarget),
			...(leftover &&
			(!leftover.sweepToId ||
				s.envelopes.some((e) => e.id === leftover.sweepToId))
				? {
						leftoverRule: leftover.rule,
						leftoverSweepToId: leftover.sweepToId,
					}
				: {}),
			limitUndo: Prisma.DbNull,
		},
	});
	forgetMonthViews(tx);
	const rows =
		month === s.current
			? await takeBackRows(
					tx,
					s,
					// Nothing to take back when the undo of the movement did it already.
					await tx.budgetMovement.findMany({
						where: {
							id: movementId ?? "",
							bookId: s.loaded.row.id,
							undoneBy: { none: {} },
						},
					}),
					input.id,
				)
			: fundDelta({
					id: input.id,
					envelopeId: env.id,
					month: s.current,
					delta:
						plannedFunding(await snapshot(tx, userId, now), env.id) - funded,
				});
	await insert(tx, s, userId, rows);
	forgetMonthViews(tx);
	const moved = await result(
		tx,
		userId,
		now,
		s,
		rows.map((r) => r.id),
	);
	return { ...moved, envelopeId: env.id };
}
