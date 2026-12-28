import type { Prisma, ShareCategorySource } from "~prisma";
import { existingCategoryIds } from "./existing.sql";

type Tx = Prisma.TransactionClient;

/** The category a server-held record names, or null when it is gone since (deleted, or its owner turned protection on). */
export async function categoryStillThere(
	tx: Tx,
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
>(tx: Tx, shares: readonly T[]): Promise<T[]> {
	const ids = shares.flatMap((s) => (s.categoryId ? [s.categoryId] : []));
	if (ids.length === 0) return [...shares];
	const there = new Set((await existingCategoryIds(tx, ids)).map((c) => c.id));
	return shares.map((s) =>
		s.categoryId && !there.has(s.categoryId)
			? { ...s, categoryId: null, categorySource: null }
			: s,
	);
}
