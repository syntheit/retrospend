import type { Prisma, PrismaClient } from "~prisma";

/** Newest first. Entries written together share their time: the id keeps each on one page. */
export const ACTIVITY_ORDER = [
	{ timestamp: "desc" },
	{ id: "desc" },
] satisfies Prisma.AuditLogEntryOrderByWithRelationInput[];

/**
 * The entries of a project after a cursor, the id of the last entry shown, in
 * ACTIVITY_ORDER. An entry that is gone names no time: then by id alone.
 */
export async function activityAfter(
	db: Pick<PrismaClient, "auditLogEntry">,
	projectId: string,
	cursor: string | undefined,
): Promise<Prisma.AuditLogEntryWhereInput> {
	if (!cursor) return {};
	const last = await db.auditLogEntry.findFirst({
		where: { id: cursor, projectId },
		select: { timestamp: true },
	});
	const id = { lt: cursor };
	if (!last) return { id };
	const { timestamp } = last;
	return { OR: [{ timestamp: { lt: timestamp } }, { timestamp, id }] };
}
