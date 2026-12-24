/** How many rows name a category, whoever owns them. holder-count.device.ts is the twin. */
import type { CATEGORY_HOLDERS } from "@retrospend/domain/category-merge/holders";
import type { Prisma } from "~prisma";

/** A holder with a foreign key to Category: the ids the database's count function knows. */
export type ForeignKeyHolderId = (typeof CATEGORY_HOLDERS)[number]["id"];

/**
 * Every row of a foreign-key holder that names the category, the ones the
 * caller cannot read included. A delete's foreign keys act on all of them, so
 * a count through the caller's client (row level security hides a shared
 * expense of a project the caller left) would be short. The database function
 * (20261127400000_category_holder_count) answers only for a category the
 * caller owns and a holder it knows; anything else is null.
 */
export async function categoryHolderCount(
	tx: Prisma.TransactionClient,
	categoryId: string,
	holder: ForeignKeyHolderId,
): Promise<number | null> {
	const [row] = await tx.$queryRaw<{ n: bigint | null }[]>`
		SELECT category_holder_count(${categoryId}, ${holder}) AS "n"`;
	return row?.n === null || row?.n === undefined ? null : Number(row.n);
}
