/**
 * income.confirmRecurring (INCOME.md §4, 2D.2): recurring income arrived.
 * One action posts the Money in row for the due date (the real amount for a
 * template whose amount varies), lands it in the account picked, advances
 * the template, and, with `usePlan`, assigns it by the envelope budget's
 * plan (plan-seam.ts). The row comes from money-in.service's recurringEntryData, the same
 * one the recurring confirm and the sidecar post. Undo
 * (income.unconfirmRecurring) removes the row, takes the plan's batch back
 * and rewinds the template.
 */

import { countedOnArrival, inBudget } from "@retrospend/domain/accounts/places";
import { endOfDay } from "@retrospend/domain/accounts/series";
import {
	homePerUnit,
	unitsForHome,
} from "@retrospend/domain/accounts/valuation";
import { Dec, dec, toMinor } from "@retrospend/domain/envelope/units";
import {
	FIGURE_LEFT_TO_SPEND,
	FIGURE_NOT_PLANNED_YET,
} from "@retrospend/domain/envelope/verdict";
import { nextDueDay } from "@retrospend/domain/recurring";
import { isDue } from "@retrospend/domain/recurring-post/due";
import { paidOnInstant } from "@retrospend/domain/recurring-post/paid-on";
import {
	INCOME_ALREADY_CONFIRMED,
	RECURRING_INCOME_NOT_FOUND,
	RecurringRefusal,
} from "@retrospend/domain/recurring-post/refusals";
import { TRPCError } from "@trpc/server";
import type { RestChoice } from "~/lib/schemas/envelope";
import type { Money } from "~/server/figures/registry";
import { forgetMonthViews } from "~/server/services/envelope/month-read";
import { recurringEntryData } from "~/server/services/money-in.service";
import type { MoneyMutation } from "~/server/services/preview/types";
import { asBadRequest } from "~/server/services/rate-types";
import { withUserZone } from "~/server/services/user-time-zone";
import type { Prisma } from "~prisma";
import {
	type AccountChange,
	homeCurrencyOf,
	lockOpenAccount,
	ratePickFor,
	reverseLegs,
	writeLeg,
} from "../accounts/ledger";
import { INCOME_FIGURES } from "./add.mutation";
import { incomeRow } from "./delete.mutation";
import {
	applyPlanFor,
	PLAN_NOT_REQUESTED,
	type PlanResult,
	undoPlan,
} from "./plan-seam";

type Tx = Prisma.TransactionClient;

export interface ConfirmRecurringIncomeInput {
	readonly templateId: string;
	/** The due date being confirmed; a repeat of the same confirm is refused. */
	readonly dueDate?: Date | null;
	/** The real amount as typed (a decimal string), required when the template's amount varies. */
	readonly amount?: string | null;
	/** The day it was really received (yyyy-MM-dd); the due date when omitted. */
	readonly paidOn?: string | null;
	/** Rate type for a foreign amount; null = the default (as income.add). */
	readonly rateType?: string | null;
	/** A typed rate: 1 unit of the template's currency = this much home. */
	readonly customRate?: string | null;
	readonly into?: string | null;
	readonly keep?: boolean | null;
	/** Use my plan (N72): assign the money by the plan in the same action. */
	readonly usePlan?: boolean;
	/** Where Use my plan puts the rest; Leave it when omitted. */
	readonly planRest?: RestChoice | null;
	readonly timeZone?: string;
}

export interface ConfirmedIncome {
	readonly expenseId: string;
	readonly templateId: string;
	/** The due date this confirm settled, for the undo to put back. */
	readonly dueAt: Date;
	readonly booked: Money | null;
	readonly into: AccountChange | null;
	readonly kept: boolean;
	readonly plan: PlanResult;
}

async function dueTemplate(
	tx: Tx,
	userId: string,
	input: ConfirmRecurringIncomeInput & { readonly timeZone: string },
) {
	const template = await tx.recurringTemplate.findFirst({
		where: { id: input.templateId, userId, isActive: true, direction: "IN" },
	});
	if (!template) {
		throw new RecurringRefusal("not_found", RECURRING_INCOME_NOT_FOUND);
	}
	if (
		input.dueDate &&
		input.dueDate.getTime() !== template.nextDueDate.getTime()
	) {
		throw new RecurringRefusal("already_posted", INCOME_ALREADY_CONFIRMED);
	}
	// Due once its day has come in the user's zone, the day every leg is dated by.
	if (!isDue(template.nextDueDate, new Date(), input.timeZone, "utc_day")) {
		throw new RecurringRefusal("not_due", INCOME_ALREADY_CONFIRMED);
	}
	return template;
}

export async function confirmRecurringIncomeIn(
	tx: Tx,
	userId: string,
	given: ConfirmRecurringIncomeInput,
): Promise<ConfirmedIncome> {
	const input = await withUserZone(tx, userId, given);
	const template = await dueTemplate(tx, userId, input);
	const paidOn = input.paidOn;
	const entry = await recurringEntryData(
		tx,
		template,
		input.amount ?? undefined,
		input.customRate
			? {
					kind: "custom",
					base: template.currency,
					value: input.customRate,
				}
			: { kind: "table", rateType: input.rateType ?? null },
		paidOn
			? asBadRequest(() =>
					paidOnInstant(paidOn, "IN", input.timeZone, template, new Date()),
				)
			: undefined,
	);
	const home = await homeCurrencyOf(tx, userId);
	const account = input.into
		? await lockOpenAccount(tx, userId, input.into)
		: null;
	const kept = input.keep ?? (account ? !inBudget(account, home) : false);
	if (kept && !account) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Pick the account it stays in",
		});
	}
	// Advance only while nextDueDate is the one read, so racing confirms post once.
	const advanced = await tx.recurringTemplate.updateMany({
		where: { id: template.id, userId, nextDueDate: template.nextDueDate },
		data: {
			nextDueDate: nextDueDay(
				template.nextDueDate,
				template.frequency,
				template.anchorDay,
			),
			anchorDay: template.anchorDay ?? template.nextDueDate.getUTCDate(),
		},
	});
	if (advanced.count === 0) {
		throw new RecurringRefusal("already_posted", INCOME_ALREADY_CONFIRMED);
	}
	const row = await tx.expense.create({
		data: { ...entry, keepInWealth: kept },
	});
	// The budget read before this write (a preview's before side) is stale now.
	forgetMonthViews(tx);
	const amount = dec(row.amount.toString());
	const day = row.date.toISOString().slice(0, 10);
	const pick = await ratePickFor(tx, [
		home,
		row.currency,
		...(account ? [account.currency] : []),
	]);
	// The home leg the row booked (bookRate, as income.add): the plan and the leg use it.
	const booked =
		row.homeAmount && row.homeCurrency === home
			? dec(row.homeAmount.toString())
			: null;
	let into: AccountChange | null = null;
	if (account) {
		const perUnit =
			account.currency === row.currency
				? null
				: homePerUnit(
						pick,
						{
							currency: account.currency,
							rateType: account.exchangeRateType,
							storedRate: account.exchangeRate,
						},
						home,
						endOfDay(day),
					);
		if (account.currency !== row.currency && (!perUnit || !booked)) {
			throw new TRPCError({
				code: "BAD_REQUEST",
				message: `No exchange rate to put ${row.currency} into ${account.currency}`,
			});
		}
		const units =
			perUnit && booked
				? unitsForHome(booked, perUnit).toDecimalPlaces(8, Dec.ROUND_HALF_EVEN)
				: amount;
		into = await writeLeg(tx, userId, {
			account,
			currency: account.currency,
			amount: units,
			date: row.date,
			source: "INCOME",
			expenseId: row.id,
			home: booked && { amount: booked, currency: home },
			countedUnits: countedOnArrival(account, kept, home) ? units : undefined,
		});
	}
	const bookedMoney = booked && {
		minor: toMinor(booked, home),
		currency: home,
	};
	const plan: PlanResult = input.usePlan
		? await applyPlanFor(tx, {
				userId,
				incomeExpenseId: row.id,
				amount: kept ? null : bookedMoney,
				rest: input.planRest ?? undefined,
			})
		: PLAN_NOT_REQUESTED;
	// Recorded on the row, so the undo takes the batch back by itself.
	if (plan.batchId) {
		await tx.expense.update({
			where: { id: row.id },
			data: { planBatchId: plan.batchId },
		});
	}
	return {
		expenseId: row.id,
		templateId: template.id,
		dueAt: template.nextDueDate,
		booked: bookedMoney,
		into,
		kept,
		plan,
	};
}

export const confirmRecurringIncome: MoneyMutation<
	ConfirmRecurringIncomeInput,
	ConfirmedIncome
> = {
	id: "income.confirmRecurring",
	touches: [
		...INCOME_FIGURES,
		"spent",
		FIGURE_NOT_PLANNED_YET,
		FIGURE_LEFT_TO_SPEND,
	],
	scope: (input) => (input.into ? { accountId: input.into } : {}),
	run: async (tx, input, actor) => {
		const value = await confirmRecurringIncomeIn(tx, actor.userId, input);
		return {
			value,
			undo: {
				kind: "revert",
				mutation: "income.unconfirmRecurring",
				rows: [
					{ table: "expense", id: value.expenseId },
					{ table: "recurring_template", id: value.templateId },
				],
			},
		};
	},
};

export interface UnconfirmRecurringIncomeInput {
	readonly expenseId: string;
	/** The due date the confirm settled; the row's own date when omitted (paid on can differ). */
	readonly dueDate?: Date | null;
	/**
	 * The template's anchor before the confirm, to put back. Only an auto post
	 * books income through the expense confirm, which keeps it in its token;
	 * a person's income confirm has none, and the anchor stays as it is.
	 */
	readonly anchorDay?: number | null;
}

/** Removes the posted row (its leg goes back) and puts the template back on that due date. */
export async function unconfirmRecurringIncomeIn(
	tx: Tx,
	userId: string,
	input: UnconfirmRecurringIncomeInput,
) {
	const row = await incomeRow(tx, userId, input.expenseId);
	if (!row.recurringTemplateId) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "This income is not from a recurring template",
		});
	}
	if (row.movedInAt) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Undo the Move in first",
		});
	}
	const template = await tx.recurringTemplate.findFirst({
		where: { id: row.recurringTemplateId, userId },
		select: { nextDueDate: true, frequency: true, anchorDay: true },
	});
	// Only the newest confirm can be undone: the template must sit exactly one
	// period after this entry. Rewinding past a later confirm would book those
	// periods again.
	const dueDate = input.dueDate ?? row.date;
	if (
		template &&
		template.nextDueDate.getTime() !==
			nextDueDay(dueDate, template.frequency, template.anchorDay).getTime()
	) {
		throw new TRPCError({
			code: "CONFLICT",
			message: "Undo the later confirm first",
		});
	}
	if (row.planBatchId) await undoPlan(tx, userId, row.planBatchId);
	const accounts = await reverseLegs(tx, userId, { expenseId: row.id });
	await tx.expense.delete({ where: { id: row.id } });
	forgetMonthViews(tx);
	if (template) {
		await tx.recurringTemplate.updateMany({
			where: {
				id: row.recurringTemplateId,
				userId,
				nextDueDate: template.nextDueDate,
			},
			data: {
				nextDueDate: dueDate,
				...(input.anchorDay !== undefined && { anchorDay: input.anchorDay }),
			},
		});
	}
	return { expenseId: row.id, templateId: row.recurringTemplateId, accounts };
}

export const unconfirmRecurringIncome: MoneyMutation<
	UnconfirmRecurringIncomeInput,
	Awaited<ReturnType<typeof unconfirmRecurringIncomeIn>>
> = {
	id: "income.unconfirmRecurring",
	touches: [
		...INCOME_FIGURES,
		"spent",
		FIGURE_NOT_PLANNED_YET,
		FIGURE_LEFT_TO_SPEND,
	],
	run: async (tx, input, actor) => {
		const value = await unconfirmRecurringIncomeIn(tx, actor.userId, input);
		return {
			value,
			undo: {
				kind: "revert",
				mutation: "income.confirmRecurring",
				rows: [{ table: "recurring_template", id: value.templateId }],
			},
		};
	},
};
