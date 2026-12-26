/**
 * An import that is not over yet stands in the way of turning protection on:
 * the turn-on deletes every import job, and the person would lose this one
 * without a word. Asked before the phone seals anything (the export), and again
 * in the commit under the user row's lock, which a new job has to hold too
 * (holdUnprotected): one that starts in between is refused there.
 */
import type { ImportJobStatus, Prisma } from "~prisma";
import { ProtectionSwitchError } from "./errors";

/** By state, so a new one has to say. */
const WAITS: Readonly<Record<ImportJobStatus, boolean>> = {
	QUEUED: true,
	PROCESSING: true,
	READY_FOR_REVIEW: true,
	REVIEWING: true,
	COMPLETED: false,
	FAILED: false,
	CANCELLED: false,
};
const WAITING = (Object.keys(WAITS) as ImportJobStatus[]).filter(
	(status) => WAITS[status],
);

export async function refuseWaitingImport(
	tx: Pick<Prisma.TransactionClient, "importJob">,
	userId: string,
): Promise<void> {
	const waiting = await tx.importJob.count({
		where: { userId, status: { in: WAITING } },
	});
	if (waiting > 0) throw new ProtectionSwitchError("import_waiting");
}
