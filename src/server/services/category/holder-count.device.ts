/**
 * holder-count.sql.ts on a phone. Every row a phone can hold is counted; a
 * shared expense the person can no longer see is not there, and its category
 * link went into their own sealed record.
 */
import type * as sql from "./holder-count.sql";

type Tx = Parameters<typeof sql.categoryHolderCount>[0];
type Count = (tx: Tx, where: { categoryId: string }) => Promise<number>;

const COUNTS: Partial<Record<sql.ForeignKeyHolderId, Count>> = {
	expense: (tx, where) => tx.expense.count({ where }),
	template: (tx, where) => tx.recurringTemplate.count({ where }),
	sharedTransaction: (tx, where) => tx.sharedTransaction.count({ where }),
	share: (tx, where) => tx.splitParticipant.count({ where }),
	budget: (tx, where) => tx.budget.count({ where }),
	envelopeLink: (tx, where) => tx.envelopeCategory.count({ where }),
	preference: (tx, where) => tx.analyticsCategoryPreference.count({ where }),
};

export const categoryHolderCount: typeof sql.categoryHolderCount = async (
	tx,
	categoryId,
	holder,
) => {
	const count = COUNTS[holder];
	return count ? count(tx, { categoryId }) : null;
};
