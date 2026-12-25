import type { Prisma } from "~prisma";

/**
 * Which of these categories still exist, whoever owns them, for a restore of a
 * server-held record. Asked of category_ids_existing (ids only, no name
 * leaves): a scoped read would drop another person's.
 */
export async function existingCategoryIds(
	tx: Pick<Prisma.TransactionClient, "$queryRaw">,
	ids: readonly string[],
): Promise<{ id: string }[]> {
	return tx.$queryRaw<{ id: string }[]>`
		SELECT category_ids_existing(${[...ids]}::text[]) AS id`;
}

/** The category a server-held record names, or null when it is gone since (deleted, or its owner turned protection on). */
export async function categoryStillThere(
	tx: Pick<Prisma.TransactionClient, "$queryRaw">,
	id: string | null | undefined,
): Promise<string | null | undefined> {
	if (!id) return id;
	return (await existingCategoryIds(tx, [id])).length > 0 ? id : null;
}
