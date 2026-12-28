/** Which categories are still there. existing.device.ts is the twin. */
import type { Prisma } from "~prisma";

/**
 * Which of these categories still exist, whoever owns them, for a restore of a
 * server-held record. Asked of category_ids_existing (ids only, no name
 * leaves): a scoped read would drop another person's. The ones it names stay
 * until the caller's transaction ends: their owner may be deleting them right
 * now by turning Advanced protection on, which this waits for. Ask before
 * writing any row, so that nobody waits for the caller meanwhile.
 */
export async function existingCategoryIds(
	tx: Prisma.TransactionClient,
	ids: readonly string[],
): Promise<{ id: string }[]> {
	if (ids.length === 0) return [];
	return tx.$queryRaw<{ id: string }[]>`
		SELECT category_ids_existing(${[...ids]}::text[]) AS id`;
}
