import { type DecimalInput, toFloat } from "@retrospend/domain/precise-decimal";

/** Decimal columns as numbers, for audit log snapshots. */
export function serializeDecimal(val: unknown): number {
	return toFloat(val as DecimalInput);
}

/**
 * A shared expense for the audit log, which everyone on it reads. The category
 * of a share is its person's own, so it is never written there.
 */
export function serializeTransaction(tx: Record<string, unknown>) {
	return {
		...tx,
		amount: serializeDecimal(tx.amount),
		splitParticipants: Array.isArray(tx.splitParticipants)
			? tx.splitParticipants.map(
					({
						categoryId: _category,
						categorySource: _source,
						...sp
					}: Record<string, unknown>) => ({
						...sp,
						shareAmount: serializeDecimal(sp.shareAmount),
						sharePercentage: sp.sharePercentage
							? serializeDecimal(sp.sharePercentage)
							: null,
					}),
				)
			: undefined,
	};
}
