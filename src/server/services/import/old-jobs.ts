import type { ImportJobStatus, Prisma, PrismaClient } from "~prisma";

/** Max completed, cancelled and failed jobs to keep per user. */
const MAX_COMPLETED_JOBS = 10;
/** And for how long: 24 hours. */
export const COMPLETED_JOB_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Deletes old completed, failed and cancelled jobs of a user. Keeps at most
 * MAX_COMPLETED_JOBS and removes any older than COMPLETED_JOB_TTL_MS.
 */
export async function deleteOldJobs(
	db: PrismaClient | Prisma.TransactionClient,
	userId: string,
) {
	const terminalStatuses: ImportJobStatus[] = [
		"COMPLETED",
		"FAILED",
		"CANCELLED",
	];
	const cutoff = new Date(Date.now() - COMPLETED_JOB_TTL_MS);

	// Delete jobs older than the TTL
	await db.importJob.deleteMany({
		where: {
			userId,
			status: { in: terminalStatuses },
			createdAt: { lt: cutoff },
		},
	});

	// If still over the cap, delete the oldest ones beyond MAX_COMPLETED_JOBS
	const remaining = await db.importJob.findMany({
		where: { userId, status: { in: terminalStatuses } },
		orderBy: { createdAt: "desc" },
		select: { id: true },
	});

	if (remaining.length > MAX_COMPLETED_JOBS) {
		const toDelete = remaining.slice(MAX_COMPLETED_JOBS).map((j) => j.id);
		await db.importJob.deleteMany({
			where: { id: { in: toDelete } },
		});
	}
}
