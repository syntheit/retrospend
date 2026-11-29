/**
 * An envelope's target as stored columns: what setup, "Set a target" and
 * "Add envelope" write (SPEC §5.4). A target typed in another currency keeps
 * that currency (D25) and is converted each month, never at save time. A new
 * target counts from the month it is set ("recalculates from today").
 */

import {
	checkTargetReferences,
	checkTargetShape,
	KIND_FOR,
	LIABILITY_TYPES,
	NO_TARGET,
	targetColumnValues,
} from "@retrospend/domain/envelope/target-columns";
import type { TargetInput } from "~/lib/schemas/envelope";
import { Prisma } from "~prisma";

type Tx = Prisma.TransactionClient;

export { KIND_FOR, LIABILITY_TYPES, NO_TARGET };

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

/** The update that replaces a target whole: nothing of the old one survives. */
export function replaceTarget(
	t: TargetInput | undefined,
	H: string,
	startMonth: number,
) {
	return { ...NO_TARGET, ...targetColumns(t, H, startMonth) };
}

/**
 * The envelope kind a target needs, its shape, and the debt or recurring
 * expense it follows: the rules are the domain's (target-columns.ts), shared
 * with the device; this reads the rows (RLS shows only the user's own).
 */
export async function checkTarget(
	tx: Tx,
	kind: string,
	target: TargetInput | null | undefined,
) {
	checkTargetShape(kind, target);
	if (!target) return;
	checkTargetReferences(target, {
		liability:
			target.kind === "BILL_LIABILITY"
				? await tx.assetAccount.findUnique({
						where: { id: target.liabilityId },
						select: { type: true },
					})
				: null,
		template:
			target.kind === "BILL_TEMPLATE"
				? await tx.recurringTemplate.findUnique({
						where: { id: target.templateId },
						select: { direction: true, frequency: true },
					})
				: null,
	});
}
