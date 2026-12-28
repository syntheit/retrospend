/**
 * existing.sql.ts on a phone. The categories it holds are the person's own, and
 * nobody else writes there, so nothing has to be held.
 */
import type * as sql from "./existing.sql";

export const existingCategoryIds: typeof sql.existingCategoryIds = async (
	tx,
	ids,
) =>
	tx.category.findMany({
		where: { id: { in: [...ids] } },
		select: { id: true },
		orderBy: { id: "asc" },
	});
