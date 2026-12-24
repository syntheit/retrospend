/**
 * The locks a payment takes: on the two people while it is written, and on the
 * splits it settled. locks.device.ts is the twin.
 */
import type { ParticipantRef } from "~/server/services/shared-expenses/types";
import type { Prisma, PrismaClient } from "~prisma";

/**
 * Serializes payment writes between `me` and `other`: taken first in the
 * transaction that reads the balance and writes rows, a second concurrent
 * payment between the same two people waits until the first commits, so its
 * balance read sees it and the over-payment cap holds. Keyed on the
 * unordered pair, so payments in either direction share one lock; released
 * on commit or rollback.
 */
export async function lockPair(
	tx: Pick<PrismaClient, "$executeRaw">,
	me: ParticipantRef,
	other: ParticipantRef,
): Promise<void> {
	const pairKey = [
		`${me.participantType}:${me.participantId}`,
		`${other.participantType}:${other.participantId}`,
	]
		.sort()
		.join("|");
	await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('settlement-pair'), hashtext(${pairKey}))`;
}

/** Locks the splits a final payment settled (`lock_settled_splits`); returns how many. */
export async function lockSplits(
	tx: Prisma.TransactionClient,
	paymentId: string,
	transactionIds: readonly string[],
): Promise<number> {
	const [{ locked }] = await tx.$queryRaw<[{ locked: number }]>`
		SELECT lock_settled_splits(${paymentId}, ${[...transactionIds]}::text[]) AS locked`;
	return Number(locked);
}
