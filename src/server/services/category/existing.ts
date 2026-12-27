import type { Prisma, ShareCategorySource } from "~prisma";

/**
 * Which of these categories still exist, whoever owns them, for a restore of a
 * server-held record. Asked of category_ids_existing (ids only, no name
 * leaves): a scoped read would drop another person's. The ones it names stay
 * until the caller's transaction ends: their owner may be deleting them right
 * now by turning Advanced protection on, which this waits for. Ask before
 * writing any row, so that nobody waits for the caller meanwhile.
 */
export async function existingCategoryIds(
	tx: Pick<Prisma.TransactionClient, "$queryRaw">,
	ids: readonly string[],
): Promise<{ id: string }[]> {
	if (ids.length === 0) return [];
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

/**
 * Shares about to be written again from a copy (an undo, a correction), without
 * the categories that are gone since; where one came from goes with it.
 */
export async function withLiveCategories<
	T extends {
		readonly categoryId?: string | null;
		readonly categorySource?: ShareCategorySource | null;
	},
>(
	tx: Pick<Prisma.TransactionClient, "$queryRaw">,
	shares: readonly T[],
): Promise<T[]> {
	const ids = shares.flatMap((s) => (s.categoryId ? [s.categoryId] : []));
	if (ids.length === 0) return [...shares];
	const there = new Set((await existingCategoryIds(tx, ids)).map((c) => c.id));
	return shares.map((s) =>
		s.categoryId && !there.has(s.categoryId)
			? { ...s, categoryId: null, categorySource: null }
			: s,
	);
}
