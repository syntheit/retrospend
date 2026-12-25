/** The book an income rule run starts from. rule-head.device.ts is the twin. */
import type { Prisma } from "~prisma";

export interface BookHead {
	id: string;
	userId: string;
	startDate: Date;
}

export type RuleHead = BookHead & { currency: string; idle: boolean };

/**
 * TODO(P7): fold this idle check into the loader's book query, so a budget
 * read without rules costs no extra query.
 *
 * The person's book and whether any rule could be waiting, in one query: an
 * active rule exists, or a run has a standing batch its row may have changed.
 */
export async function ruleHead(
	tx: Prisma.TransactionClient,
	userId: string,
): Promise<RuleHead | null> {
	const [b] = await tx.$queryRaw<
		Array<{ id: string; startDate: Date; currency: string; idle: boolean }>
	>`
		SELECT b.id, b."startDate", b.currency,
		       NOT EXISTS (SELECT 1 FROM income_rule r
		                    WHERE r."bookId" = b.id AND r.active AND r."archivedAt" IS NULL)
		   AND NOT EXISTS (SELECT 1 FROM income_rule_run x
		                    WHERE x."bookId" = b.id AND NOT x.skipped AND x."batchId" IS NOT NULL)
		       AS idle
		  FROM budget_book b
		 WHERE b."createdById" = ${userId} AND b."isPersonal" AND b."defaultEnvelopeId" IS NOT NULL
		 LIMIT 1`;
	return b ? { ...b, userId } : null;
}
