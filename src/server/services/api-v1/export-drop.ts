/**
 * Deletes export jobs with their files. The transaction that drops a row lists
 * its file for deletion (protection/pending-files.ts), so a file that cannot be
 * deleted now is not left on disk with nothing that names it: the hourly sweep
 * tries again.
 */
import { db as ownerDb } from "~/server/db";
import { userTransaction, withOwnerRole } from "~/server/db-tx";
import {
	deletePendingFilesById,
	listPendingFiles,
	type PendingFile,
} from "~/server/services/protection/pending-files";
import { Prisma } from "~prisma";
import type { Caller } from "./caller";

/**
 * Drops the rows and answers their files as they were at that moment: one that
 * was named since anybody looked is among them.
 */
async function dropRows(
	tx: Prisma.TransactionClient,
	which: Prisma.Sql,
): Promise<{ rows: number; files: PendingFile[] }> {
	const gone = await tx.$queryRaw<{ path: string | null }[]>`
		DELETE FROM "export_job" WHERE ${which} RETURNING "storagePath" AS "path"`;
	return {
		rows: gone.length,
		files: gone.flatMap(({ path }) =>
			path ? [{ store: "export" as const, path }] : [],
		),
	};
}

/** The caller's own jobs among the ones named, under their row-level security. */
async function dropOwn(caller: Caller, which: Prisma.Sql): Promise<void> {
	const { userId } = caller.principal;
	const listed = await userTransaction(caller.db, userId, async (tx) => {
		const { files } = await dropRows(
			tx,
			Prisma.sql`"userId" = ${userId} AND ${which}`,
		);
		return withOwnerRole(tx, () => listPendingFiles(tx, files));
	});
	await deletePendingFilesById(listed);
}

export const dropExport = (caller: Caller, id: string) =>
	dropOwn(caller, Prisma.sql`"id" = ${id}`);

const expiredAt = (now: Date) =>
	Prisma.sql`"expiresAt" < ${now.toISOString()}::timestamp`;

export const dropExpiredExports = (caller: Caller, now = new Date()) =>
	dropOwn(caller, expiredAt(now));

/** Every account's expired jobs, `limit` at most, on the owner connection; answers how many went. */
export async function dropExpiredOfAll(
	now: Date,
	limit: number,
): Promise<number> {
	const { rows, listed } = await ownerDb.$transaction(async (tx) => {
		const { rows, files } = await dropRows(
			tx,
			Prisma.sql`"id" IN (SELECT "id" FROM "export_job" WHERE ${expiredAt(now)} LIMIT ${limit})`,
		);
		return { rows, listed: await listPendingFiles(tx, files) };
	});
	await deletePendingFilesById(listed);
	return rows;
}
