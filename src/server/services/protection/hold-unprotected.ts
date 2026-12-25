import { ProtectedAccountError } from "~/server/api/protection/guard";
import { withOwnerRole } from "~/server/db-tx";
import type { Prisma } from "~prisma";
import { lockUser } from "./commit";
import { ProtectionSwitchError } from "./errors";

/**
 * Refuses a protected account, and keeps one that is not as it is until the
 * transaction ends: a turn-on waits for it, and this waits for a turn-on that is
 * committing. For a write of personal text into a table without the guard
 * trigger (20261224100000), which the turn-on empties: with `isProtectedNow`
 * alone the row could come right after it did. Call it before the write, in the
 * same user transaction.
 */
export async function holdUnprotected(
	tx: Prisma.TransactionClient,
	userId: string,
): Promise<void> {
	try {
		await withOwnerRole(tx, () => lockUser(tx, userId, "OFF", "SHARE"));
	} catch (error) {
		if (error instanceof ProtectionSwitchError)
			throw new ProtectedAccountError();
		throw error;
	}
}
