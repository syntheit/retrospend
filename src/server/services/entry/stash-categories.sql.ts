/**
 * The categories an undo puts back on shared rows, kept beside its stash
 * (undo-stash.ts). stash-categories.device.ts is the twin.
 */
import type { Prisma, ShareCategorySource } from "~prisma";

type Tx = Prisma.TransactionClient;

/** The category of the shared expense or share `rowId`, and where a share's came from. */
export interface FiledRow {
	readonly rowId: string;
	readonly categoryId: string;
	readonly categorySource?: ShareCategorySource | null;
}

/**
 * Rows of their own, never part of the body: a category in there may be another
 * person's, whose turn-on has to find and delete it (turn-on.ts). They go with
 * the stash.
 */
export async function keepStashCategories(
	tx: Tx,
	{ id: stashId, userId }: { id: string; userId: string },
	rows: readonly FiledRow[],
): Promise<void> {
	if (rows.length === 0) return;
	await tx.undoStashCategory.createMany({
		data: rows.map((row) => ({ ...row, stashId, userId })),
	});
}

/** What was kept with this stash. Ask before the stash is deleted. */
export async function stashCategoriesOf(
	tx: Tx,
	stashId: string,
): Promise<FiledRow[]> {
	return tx.undoStashCategory.findMany({
		where: { stashId },
		select: { rowId: true, categoryId: true, categorySource: true },
	});
}
