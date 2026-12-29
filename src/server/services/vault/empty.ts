import type { db as globalDb } from "~/server/db";
import { userTransaction, withOwnerRole } from "~/server/db-tx";
import { Prisma } from "~prisma";
import { COMMIT_TIMEOUT_MS, lockKeySet, lockUser } from "../protection/commit";

/**
 * Deletes every record of the account's vault, only while protection is off: the
 * plain rows are all there then, and the sealed ones are copies that a turn-on
 * left which did not end.
 *
 * A phone reads more from the answer: no commit of a turn-on sent before it can
 * land any more, as the head it names is gone and nobody seals with its nonce
 * again (`lockVault`). So this takes the locks of a commit, in the order a commit
 * takes them. One that is at work is waited for, for as long as it may take, and
 * then this is refused (`wrong_state`) or finds what it left. The key set's lock
 * waits for an upload at work, whose records go too. On the owner connection: the
 * app role cannot delete them.
 */
export async function emptyVault(
	db: typeof globalDb,
	userId: string,
): Promise<{ removed: number }> {
	return userTransaction(
		db,
		userId,
		(tx) =>
			withOwnerRole(tx, async () => {
				await lockUser(tx, userId, "OFF");
				await lockKeySet(tx, userId);
				const removed = await tx.$executeRaw`
					DELETE FROM "vault_record" WHERE "userId" = ${userId}`;
				return { removed };
			}),
		{
			timeout: COMMIT_TIMEOUT_MS,
			// Each statement after a lock has to see what whoever held it committed.
			isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
		},
	);
}
