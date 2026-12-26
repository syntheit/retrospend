/**
 * The files that have to be deleted (20261224300000_pending_file): the ones a
 * protection switch leaves, listed in its commit, and one that is written before
 * the row that names it, an uploaded picture or a finished export, listed first
 * and taken off by the transaction that names it. Otherwise a row leaves the list
 * only when its file is gone, so a crash or a failed delete is made good by the
 * hourly sweep (retention-sweep.ts). Owner connection only.
 */
import { db } from "~/server/db";
import { removeExport } from "~/server/export-storage";
import type { Prisma } from "~prisma";
import { deleteKeptPicture } from "../accounts/picture";

export interface PendingFile {
	readonly store: "upload" | "export";
	readonly path: string;
}

const SWEEP_BATCH = 200;

/** Lists files to delete from `dueAt` on, and returns the ids of the rows. */
export async function listPendingFiles(
	tx: Pick<Prisma.TransactionClient, "pendingFile">,
	files: readonly PendingFile[],
	dueAt = new Date(),
): Promise<string[]> {
	if (files.length === 0) return [];
	const rows = await tx.pendingFile.createManyAndReturn({
		data: files.map(({ store, path }) => ({ store, path, dueAt })),
		select: { id: true },
	});
	return rows.map((r) => r.id);
}

/**
 * Takes files off the list that a row names from this commit on. False when the
 * sweep took one first: the caller must not commit.
 */
export async function keepPendingFiles(
	tx: Pick<Prisma.TransactionClient, "pendingFile">,
	ids: readonly string[],
): Promise<boolean> {
	const { count } = await tx.pendingFile.deleteMany({
		where: { id: { in: [...ids] } },
	});
	return count === ids.length;
}

/** Deletes the files and takes each off the list once it is gone. Never throws: what fails stays listed. */
export async function deletePendingFiles(
	rows: readonly { id: string; store: string; path: string }[],
): Promise<number> {
	let deleted = 0;
	for (const { id, store, path } of rows) {
		try {
			// A listed upload is always an account picture, and only one is deleted.
			await (store === "export" ? removeExport(path) : deleteKeptPicture(path));
			await db.pendingFile.deleteMany({ where: { id } });
			deleted += 1;
		} catch {
			console.error(
				"A listed file could not be deleted; the sweep tries again",
			);
		}
	}
	return deleted;
}

export async function deletePendingFilesById(
	ids: readonly string[],
): Promise<void> {
	await deletePendingFiles(
		await db.pendingFile.findMany({ where: { id: { in: [...ids] } } }),
	);
}

/** Every file that is due, for the hourly sweep. One that fails waits for the next run. */
export async function sweepPendingFiles(now = new Date()): Promise<number> {
	let deleted = 0;
	let after: string | undefined;
	for (;;) {
		const batch = await db.pendingFile.findMany({
			where: { dueAt: { lte: now }, ...(after && { id: { gt: after } }) },
			orderBy: { id: "asc" },
			take: SWEEP_BATCH,
		});
		deleted += await deletePendingFiles(batch);
		after = batch.at(-1)?.id;
		if (batch.length < SWEEP_BATCH) return deleted;
	}
}
