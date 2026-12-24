/** rule-head.sql.ts on a phone. */
import type * as sql from "./rule-head.sql";

export const ruleHead: typeof sql.ruleHead = async (tx, userId) => {
	const book = await tx.budgetBook.findFirst({
		where: {
			createdById: userId,
			isPersonal: true,
			defaultEnvelopeId: { not: null },
		},
		select: { id: true, startDate: true, currency: true },
	});
	if (!book) return null;
	const rules = await tx.incomeRule.count({
		where: { bookId: book.id, active: true, archivedAt: null },
	});
	const runs = await tx.incomeRuleRun.count({
		where: { bookId: book.id, skipped: false, batchId: { not: null } },
	});
	return { ...book, userId, idle: rules === 0 && runs === 0 };
};
