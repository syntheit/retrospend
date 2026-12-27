/**
 * What the undo of a shared edit needs that is another person's: the row id,
 * share category and source of each person that edit took off, and the category
 * of the expense when it is not the editor's own and the edit changed it. Kept
 * in the editor's own undo stash, so it is what the server read before the
 * edit, never what a caller says, and the editor is handed only the stash id.
 */
import type { Prisma } from "~prisma";
import { categoryStillThere, withLiveCategories } from "../category/existing";
import type { KeptShare } from "../shared-expenses/rewrite-shares";
import { sameParticipant } from "../shared-expenses/types";
import {
	invalidUndo,
	putUndoStash,
	takeStashWithCategories,
} from "./undo-stash";

type Tx = Prisma.TransactionClient;

interface RemovedShares {
	readonly transactionId: string;
	readonly shares: readonly (Omit<KeptShare, "categoryId" | "categorySource"> &
		// In a copy made before 20261227200000 only.
		Partial<KeptShare>)[];
	/** The edit changed a category of the expense that is another person's. */
	readonly category?: boolean;
}

export interface BeforeEdit {
	readonly shares: readonly KeptShare[];
	/** The category of the expense, when it is another person's. */
	readonly othersCategory: string | null;
}

/** After an edit: keeps what of `before` is another person's and gone, if anything. */
export async function keepRemovedShares(
	tx: Tx,
	userId: string,
	transactionId: string,
	before: BeforeEdit,
): Promise<string | undefined> {
	const after = await tx.sharedTransaction.findUnique({
		where: { id: transactionId },
		select: {
			categoryId: true,
			splitParticipants: {
				select: { participantType: true, participantId: true },
			},
		},
	});
	const removed = before.shares.filter(
		(was) => !after?.splitParticipants.some((now) => sameParticipant(now, was)),
	);
	const category =
		before.othersCategory !== null &&
		before.othersCategory !== after?.categoryId;
	if (removed.length === 0 && !category) return undefined;
	const body: RemovedShares = {
		transactionId,
		shares: removed.map(({ participantType, participantId, id }) => ({
			participantType,
			participantId,
			id,
		})),
		...(category && { category }),
	};
	return putUndoStash(tx, userId, body, {
		categories: [
			...removed.map(({ id, categoryId, categorySource }) => ({
				rowId: id,
				categoryId,
				categorySource,
			})),
			...(category
				? [{ rowId: transactionId, categoryId: before.othersCategory }]
				: []),
		],
	});
}

/**
 * Takes them out again for the undo of that edit, of that expense only. A
 * category deleted since leaves its share, or the expense, without one;
 * `categoryId` is left out when the edit did not change the expense's.
 */
export async function takeRemovedShares(
	tx: Tx,
	userId: string,
	stash: string,
	transactionId: string,
): Promise<{ shares: KeptShare[]; categoryId?: string | null }> {
	const { body, categories } = await takeStashWithCategories<
		Partial<RemovedShares>
	>(tx, userId, stash);
	if (body.transactionId !== transactionId || !body.shares) throw invalidUndo();
	const shares = await withLiveCategories(
		tx,
		body.shares.map((share) => ({
			categoryId: null,
			categorySource: null,
			...share,
			...categories.get(share.id),
		})),
	);
	if (!body.category) return { shares };
	const filed = categories.get(transactionId)?.categoryId;
	return {
		shares,
		categoryId: (await categoryStillThere(tx, filed)) ?? null,
	};
}
