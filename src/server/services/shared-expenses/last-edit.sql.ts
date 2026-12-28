/** The newest edit in the history of a shared expense. last-edit.device.ts is the twin. */
import type { Prisma, PrismaClient } from "~prisma";

export type LastEdit = Pick<
	Prisma.AuditLogEntryGetPayload<object>,
	"actorType" | "actorId" | "changes"
>;

export async function lastEditOf(
	db: PrismaClient | Prisma.TransactionClient,
	transactionId: string,
): Promise<LastEdit | null> {
	return (db as PrismaClient).auditLogEntry.findFirst({
		where: {
			targetType: "SHARED_TRANSACTION",
			targetId: transactionId,
			action: "EDITED",
		},
		orderBy: [{ timestamp: "desc" }, { id: "desc" }],
		select: { actorType: true, actorId: true, changes: true },
	});
}
