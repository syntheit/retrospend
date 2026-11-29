/**
 * An envelope's target as stored columns: what setup, "Set a target" and
 * "Add envelope" write (SPEC §5.4). A target typed in another currency keeps
 * that currency (D25) and is converted each month, never at save time. A new
 * target counts from the month it is set ("recalculates from today").
 */

import { EnvelopeError } from "@retrospend/domain/envelope/errors";
import {
	checkTargetShape,
	KIND_FOR,
	targetColumnValues,
} from "@retrospend/domain/envelope/target-columns";
import { REPEAT_MONTHS } from "@retrospend/domain/envelope/target-input";
import type { TargetInput } from "~/lib/schemas/envelope";
import { Prisma } from "~prisma";

type Tx = Prisma.TransactionClient;

export { KIND_FOR };

export const LIABILITY_TYPES = [
	"LIABILITY_LOAN",
	"LIABILITY_CREDIT_CARD",
	"LIABILITY_MORTGAGE",
] as const;

/** The columns of a target, for a row that has none yet (setup, create): the domain's columns with the amounts as database decimals. */
export function targetColumns(
	t: TargetInput | undefined,
	H: string,
	startMonth: number,
) {
	const { targetAmount, targetMonthlyAmount, ...rest } = targetColumnValues(
		t,
		H,
		startMonth,
	);
	const decimal = (v: string | null | undefined) =>
		v === undefined || v === null ? v : new Prisma.Decimal(v);
	return {
		...rest,
		...(targetAmount !== undefined && { targetAmount: decimal(targetAmount) }),
		...(targetMonthlyAmount !== undefined && {
			targetMonthlyAmount: decimal(targetMonthlyAmount),
		}),
	};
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

/** The update that replaces a target whole: nothing of the old one survives. */
export function replaceTarget(
	t: TargetInput | undefined,
	H: string,
	startMonth: number,
) {
	return { ...NO_TARGET, ...targetColumns(t, H, startMonth) };
}

function invalid(message: string): never {
	throw new EnvelopeError("INVALID", message);
}

/**
 * The envelope kind a target needs, its shape (the domain's check), and the
 * template or debt it follows (read here). RLS shows only the user's own rows.
 */
export async function checkTarget(
	tx: Tx,
	kind: string,
	target: TargetInput | null | undefined,
) {
	checkTargetShape(kind, target);
	if (!target) return;
	if (target.kind === "BILL_LIABILITY") {
		const n = await tx.assetAccount.count({
			where: {
				id: target.liabilityId,
				type: { in: [...LIABILITY_TYPES] },
			},
		});
		if (n !== 1) invalid("a bill follows one of your debts");
	}
	if (target.kind === "BILL_TEMPLATE") {
		const t = await tx.recurringTemplate.findFirst({
			where: { id: target.templateId, direction: "OUT" },
			select: { frequency: true },
		});
		if (!t || REPEAT_MONTHS[t.frequency] === undefined)
			invalid(
				"a bill follows a recurring expense that repeats monthly, quarterly or yearly",
			);
	}
}
