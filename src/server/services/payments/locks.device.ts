/**
 * locks.sql.ts on a phone, which runs a forgive only to preview it: one process
 * with nobody to wait for, and the same splits marked, which roll back.
 */
import type * as sql from "./locks.sql";

export const lockPair: typeof sql.lockPair = async () => {};

export const lockSplits: typeof sql.lockSplits = async (
	tx,
	paymentId,
	transactionIds,
) => {
	const { count } = await tx.sharedTransaction.updateMany({
		where: {
			id: { in: Array.from(transactionIds) },
			isLocked: false,
			correctsId: null,
		},
		data: { isLocked: true, lockedByPaymentId: paymentId },
	});
	return count;
};
