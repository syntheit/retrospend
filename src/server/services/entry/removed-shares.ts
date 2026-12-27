/**
 * What the undo of a shared edit needs about the people that edit took off:
 * each one's row id, share category and source. Kept in the editor's own undo
 * stash, so it is what the server read before the edit, never what a caller
 * says, and the editor is handed only the stash id.
 */
import type { Prisma } from "~prisma";
import { withLiveCategories } from "../category/existing";
import type { KeptShare } from "../shared-expenses/rewrite-shares";
import { sameParticipant } from "../shared-expenses/types";
import { invalidUndo, putUndoStash, takeUndoStash } from "./undo-stash";

type Tx = Prisma.TransactionClient;

interface RemovedShares {
	readonly transactionId: string;
	readonly shares: readonly KeptShare[];
}

/** After an edit: keeps the rows of `before` whose person is gone, if any. */
export async function keepRemovedShares(
	tx: Tx,
	userId: string,
	transactionId: string,
	before: readonly KeptShare[],
): Promise<string | undefined> {
	const after = await tx.splitParticipant.findMany({
		where: { transactionId },
		select: { participantType: true, participantId: true },
	});
	const shares = before
		.filter((was) => !after.some((now) => sameParticipant(now, was)))
		.map((r) => ({
			participantType: r.participantType,
			participantId: r.participantId,
			id: r.id,
			categoryId: r.categoryId,
			categorySource: r.categorySource,
		}));
	if (shares.length === 0) return undefined;
	return putUndoStash(tx, userId, { transactionId, shares });
}

/**
 * Takes them out again for the undo of that edit, of that expense only. A
 * category deleted since leaves its share without one.
 */
export async function takeRemovedShares(
	tx: Tx,
	userId: string,
	stash: string,
	transactionId: string,
): Promise<KeptShare[]> {
	const kept = await takeUndoStash<Partial<RemovedShares>>(tx, userId, stash);
	if (kept.transactionId !== transactionId || !kept.shares) throw invalidUndo();
	return withLiveCategories(tx, kept.shares);
}
