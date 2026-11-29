/**
 * An envelope's target as stored columns, and the shape check that comes
 * before it (SPEC §5.4): the pure half of what the server's target-write.ts
 * did, so the device writes the same columns from the same input (M7 tranche
 * 2, Revision 2 item 7). What stays on the server is every check that reads
 * the database: the debt a bill follows must be one of the person's liability
 * accounts, and the recurring expense must be an OUT template that repeats
 * monthly, quarterly or yearly.
 *
 * The rest of what setting a target decides is here too, so the server and the
 * device refuse and write the same thing: the envelope rules (`checkTargetEnvelope`),
 * the two references a bill follows (`checkTargetReferences`, over the rows each
 * side read), the cleared columns (`NO_TARGET`) and the leftover rule a new
 * Monthly envelope takes (`leftoverDefault`).
 *
 * Amounts leave as decimal strings in the target's own currency, normalized
 * the way the sync rows' decimals are (no trailing zeros: ARS 150000 minor
 * is "1500", JPY 1500 is "1500", KWD 1500 minor is "1.5"). The server turns
 * them into Prisma decimals at its edge; this module holds no decimal class
 * of the database's.
 */

import { EnvelopeError } from "./errors";
import { REPEAT_MONTHS } from "./target-input";
import { savingsShape } from "./targets";
import { TargetConfigError } from "./types";
import { fromMinor } from "./units";

type BillRepeat = "WEEKLY" | "BIWEEKLY" | "MONTHLY" | "QUARTERLY" | "YEARLY";

/** A target as the app writes it: amounts in minor units of `currency` (default: the book currency, D25). */
export type TargetInputShape =
	| {
			kind: "MONTHLY";
			amountMinor: number;
			mode: "REFILL" | "SET_ASIDE";
			cadence: "MONTH" | "WEEK";
			currency?: string | undefined;
	  }
	| {
			kind: "BILL";
			amountMinor: number;
			dueDate: string;
			repeat: BillRepeat | null;
			currency?: string | undefined;
	  }
	| { kind: "BILL_TEMPLATE"; templateId: string }
	| { kind: "BILL_LIABILITY"; liabilityId: string }
	| {
			kind: "SAVINGS";
			amountMinor?: number | undefined;
			dueDate?: string | undefined;
			monthlyMinor?: number | undefined;
			currency?: string | undefined;
	  };

/** The envelope kind each target input needs. */
export const KIND_FOR: Record<TargetInputShape["kind"], string> = {
	MONTHLY: "MONTHLY",
	BILL: "BILL",
	BILL_TEMPLATE: "BILL",
	BILL_LIABILITY: "BILL",
	SAVINGS: "SAVINGS",
};

function invalid(message: string): never {
	throw new EnvelopeError("INVALID", message);
}

/**
 * The envelope kind a target needs, and the shape of a savings goal. Throws
 * EnvelopeError INVALID; reads nothing else, so the server and the device
 * refuse the same inputs.
 */
export function checkTargetShape(
	kind: string,
	target: TargetInputShape | null | undefined,
): void {
	if (!target) {
		if (kind !== "NONE" && kind !== "MONTHLY")
			invalid("a bill or a goal needs a target");
		return;
	}
	if (KIND_FOR[target.kind] !== kind)
		invalid(
			`a ${target.kind} target needs a ${KIND_FOR[target.kind]} envelope`,
		);
	if (target.kind === "SAVINGS") {
		try {
			savingsShape({
				amount: target.amountMinor,
				dueMonth: target.dueDate ? 1 : null,
				monthly: target.monthlyMinor,
			});
		} catch (error) {
			if (error instanceof TargetConfigError) invalid(error.message);
			throw error;
		}
	}
}

/** The account types a bill can follow as a debt. */
export const LIABILITY_TYPES = [
	"LIABILITY_LOAN",
	"LIABILITY_CREDIT_CARD",
	"LIABILITY_MORTGAGE",
] as const;

/** A style's leftover rule for Monthly envelopes (SPEC §5.7): Limits starts fresh each month. */
export function leftoverDefault(style: string): "CARRY" | "RETURN" {
	return style === "LIMITS" ? "RETURN" : "CARRY";
}

/**
 * What an envelope's own state allows a target to be: Everything else is a
 * Monthly or No target envelope, and an envelope linked to a Wealth account
 * stays a savings goal. Throws EnvelopeError INVALID.
 */
export function checkTargetEnvelope(
	env: { id: string; wealthAccountId: string | null },
	defaultEnvelopeId: string | null,
	kind: string,
): void {
	if (env.id === defaultEnvelopeId && kind !== "MONTHLY" && kind !== "NONE")
		invalid("Everything else is a Monthly or No target envelope");
	if (env.wealthAccountId && kind !== "SAVINGS")
		invalid("an envelope linked to a Wealth account stays a savings goal");
}

/**
 * The debt or the recurring expense a bill follows, over the rows the caller
 * read (null: no such row, or not the person's): the debt must be one of the
 * person's liability accounts, and the recurring expense an OUT template that
 * repeats monthly, quarterly or yearly. Throws EnvelopeError INVALID; a target
 * that follows neither has nothing to check.
 */
export function checkTargetReferences(
	target: TargetInputShape | null | undefined,
	rows: {
		liability: { type: string } | null;
		template: { direction: string; frequency: string } | null;
	},
): void {
	if (target?.kind === "BILL_LIABILITY") {
		const { liability } = rows;
		if (
			!liability ||
			!(LIABILITY_TYPES as readonly string[]).includes(liability.type)
		)
			invalid("a bill follows one of your debts");
	}
	if (target?.kind === "BILL_TEMPLATE") {
		const { template } = rows;
		if (
			!template ||
			template.direction !== "OUT" ||
			(REPEAT_MONTHS as Record<string, number | undefined>)[
				template.frequency
			] === undefined
		)
			invalid(
				"a bill follows a recurring expense that repeats monthly, quarterly or yearly",
			);
	}
}

/** Every target column cleared: the base a replacement is written over. */
export const NO_TARGET = {
	targetAmount: null,
	targetMode: "REFILL",
	targetCadence: "MONTH",
	targetMonthlyAmount: null,
	targetCurrency: null,
	targetDueDate: null,
	targetRepeat: null,
	targetTemplateId: null,
	targetLiabilityId: null,
	targetStartMonth: null,
} as const;

/** The columns of a target, as the database stores them: amounts as decimal strings, a due date as a UTC day. */
export interface TargetColumns {
	targetAmount?: string | null;
	targetMode?: "REFILL" | "SET_ASIDE";
	targetCadence?: "MONTH" | "WEEK";
	targetMonthlyAmount?: string | null;
	targetCurrency?: string | null;
	targetDueDate?: Date | null;
	targetRepeat?: BillRepeat | null;
	targetStartMonth?: number | null;
	targetTemplateId?: string | null;
	targetLiabilityId?: string | null;
}

/** The columns of a target, for a row that has none yet (setup, create). `startMonth` is the first budget month it counts from. */
export function targetColumnValues(
	t: TargetInputShape | undefined,
	bookCurrency: string,
	startMonth: number,
): TargetColumns {
	if (!t) return {};
	if (t.kind === "BILL_TEMPLATE")
		return { targetTemplateId: t.templateId, targetStartMonth: startMonth };
	if (t.kind === "BILL_LIABILITY")
		return { targetLiabilityId: t.liabilityId, targetStartMonth: startMonth };
	const currency = t.currency ?? bookCurrency;
	const amount = (minor: number | undefined) =>
		minor === undefined ? null : fromMinor(minor, currency).toString();
	const day = (d: string | undefined) =>
		d ? new Date(`${d}T00:00:00Z`) : null;
	const base = {
		targetCurrency: currency === bookCurrency ? null : currency,
		targetStartMonth: startMonth,
	};
	if (t.kind === "MONTHLY")
		return {
			...base,
			targetAmount: amount(t.amountMinor),
			targetMode: t.mode,
			targetCadence: t.cadence,
		};
	if (t.kind === "BILL")
		return {
			...base,
			targetAmount: amount(t.amountMinor),
			targetDueDate: day(t.dueDate),
			targetRepeat: t.repeat,
		};
	return {
		...base,
		targetAmount: amount(t.amountMinor),
		targetDueDate: day(t.dueDate),
		targetMonthlyAmount: amount(t.monthlyMinor),
	};
}
