/**
 * The counted units of an account, moved by a statement of its own so the
 * account's `updatedAt` stays (budget bookkeeping is no edit). The caps are the
 * leg trigger's. counted.device.ts is the twin.
 */
import type { Prisma } from "~prisma";

type Tx = Prisma.TransactionClient;

/** Takes `units` back from what the budget counts of an account, never below zero. */
export async function releaseCounted(
	tx: Tx,
	accountId: string,
	units: Prisma.Decimal,
): Promise<void> {
	await tx.$executeRaw`UPDATE "asset_account"
		SET "countedUnits" = GREATEST(0, "countedUnits" - ${units})
		WHERE "id" = ${accountId}`;
}

/** Never more counted than the account holds. */
export async function capCounted(tx: Tx, accountId: string): Promise<void> {
	await tx.$executeRaw`SELECT account_cap_counted(${accountId})`;
}
