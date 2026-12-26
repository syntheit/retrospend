import type { ExportRequest } from "@retrospend/api-contract";
import { ProtectedAccountError } from "~/server/api/protection/guard";
import { dayKey } from "@retrospend/domain/time-zone";
import { db as ownerDb } from "~/server/db";
import {
	userTransaction,
	WRITE_TRANSACTION,
	withOwnerRole,
} from "~/server/db-tx";
import { holdUnprotected } from "~/server/services/protection/hold-unprotected";
import { isProtectedNow } from "~/server/services/protection/now";
import {
	deletePendingFilesById,
	keepPendingFiles,
	listPendingFiles,
} from "~/server/services/protection/pending-files";
import { newExportPath, putExport } from "~/server/export-storage";
import { exportAccountZip } from "~/server/services/export/account-zip";
import type { ExportContext } from "~/server/services/export/context";
import {
	exportPersonHistory,
	exportPersonSettlementPlan,
} from "~/server/services/export/person-csv";
import { exportPersonPdf } from "~/server/services/export/person-pdf";
import {
	exportBillingPeriodSummary,
	exportProjectExpenses,
	exportSettlementPlan,
} from "~/server/services/export/project-csv";
import { exportProjectPdf } from "~/server/services/export/project-pdf";
import { createLimiter } from "./limiter";
import { scopedDbFor } from "./scoped-db";
import { type BridgeCaller, trpcExpense } from "./trpc-bridge";

/**
 * Builds one export in the background. The documents are the ones the web
 * app downloads (services/export); this only stores their bytes. A failure
 * is recorded on the job and never thrown at the request that started it.
 */

type Built = { bytes: Buffer; fileName: string; contentType: string };

const CSV = "text/csv; charset=utf-8";

const csv = (r: { csv: string; filename: string }): Built => ({
	bytes: Buffer.from(r.csv, "utf8"),
	fileName: r.filename,
	contentType: CSV,
});

const pdf = (r: { pdf: Buffer; filename: string }): Built => ({
	bytes: r.pdf,
	fileName: r.filename,
	contentType: "application/pdf",
});

async function build(
	ctx: ExportContext,
	who: BridgeCaller,
	req: ExportRequest,
): Promise<Built> {
	switch (req.kind) {
		case "data": {
			const r = await exportAccountZip(ctx.db, ctx.userId, ctx.timeZone);
			return {
				bytes: r.bytes,
				fileName: r.filename,
				contentType: "application/zip",
			};
		}
		case "expenses": {
			const r = await (await trpcExpense(who)).exportCsv({
				expenseIds: req.expenseIds,
			});
			return csv({
				csv: r.csv,
				filename: `expenses-${dayKey(new Date(), who.timeZone)}.csv`,
			});
		}
		case "project_expenses":
			return csv(await exportProjectExpenses(ctx, req));
		case "project_settlement_plan":
			return csv(await exportSettlementPlan(ctx, req));
		case "project_billing_period":
			return csv(await exportBillingPeriodSummary(ctx, req));
		case "project_pdf":
			return pdf(await exportProjectPdf(ctx, req));
		case "person_history":
			return csv(await exportPersonHistory(ctx, req));
		case "person_settlement_plan":
			return csv(await exportPersonSettlementPlan(ctx, req));
		case "person_pdf":
			return pdf(await exportPersonPdf(ctx, req));
	}
}

/** The reason an export of a protected account fails with, in the plain `error` column. */
const PROTECTED_CODE = "protected_account";

function messageOf(error: unknown): string {
	if (error instanceof ProtectedAccountError) return PROTECTED_CODE;
	const text = error instanceof Error ? error.message : "The export failed";
	return text.slice(0, 500);
}

/** At most this many documents are built at once; the rest wait as queued jobs. */
export const MAX_CONCURRENT_BUILDS = 2;

const limit = createLimiter(MAX_CONCURRENT_BUILDS);

export function runExportJob(jobId: string, userId: string) {
	return limit(() => buildAndStore(jobId, userId));
}

/** How long a stored file may wait for its row to name it. */
const NAME_WAIT_MS = 60 * 60 * 1000;

/**
 * Stores the file, then names it on the job. It is listed for deletion first, so
 * whatever stops this in between, a crash included, leaves no file that no row
 * names: the list is where the hourly sweep finds it.
 */
async function storeFile(
	job: { id: string; userId: string },
	built: Built,
): Promise<void> {
	const { id, userId } = job;
	const path = newExportPath(userId, id);
	const listed = await listPendingFiles(
		ownerDb,
		[{ store: "export", path }],
		new Date(Date.now() + NAME_WAIT_MS),
	);
	try {
		await putExport(path, built.bytes);
		await userTransaction(
			scopedDbFor(userId),
			userId,
			async (tx) => {
				// First: a turn-on lists the files that are named, then deletes the jobs.
				// Between the two this would name one that nothing deletes anymore.
				await holdUnprotected(tx, userId);
				// update by id, not updateMany: the file name is user text, sealed under
				// its row id. A job deleted while it ran is not there anymore (P2025).
				await tx.exportJob.update({
					where: { id, userId },
					data: {
						status: "READY",
						fileName: built.fileName.slice(0, 255),
						contentType: built.contentType,
						sizeBytes: built.bytes.length,
						storagePath: path,
						completedAt: new Date(),
					},
					select: { id: true },
				});
				if (!(await withOwnerRole(tx, () => keepPendingFiles(tx, listed))))
					throw new Error("The export took too long");
			},
			WRITE_TRANSACTION,
		);
	} catch (error) {
		await deletePendingFilesById(listed);
		throw error;
	}
}

async function buildAndStore(jobId: string, userId: string) {
	const db = scopedDbFor(userId);
	// A protected account's export is never built: refused before the claim, no file.
	if (await isProtectedNow(userId)) {
		await db.exportJob.updateMany({
			where: { id: jobId, userId, status: "QUEUED" },
			data: {
				status: "FAILED",
				error: PROTECTED_CODE,
				completedAt: new Date(),
			},
		});
		return;
	}
	// Claims the job, so a second runner never builds it again.
	const claimed = await db.exportJob.updateMany({
		where: { id: jobId, userId, status: "QUEUED" },
		data: { status: "RUNNING", startedAt: new Date() },
	});
	if (claimed.count === 0) return;
	try {
		const job = await db.exportJob.findFirstOrThrow({
			where: { id: jobId, userId },
		});
		const built = await build(
			{ db, userId, timeZone: job.timeZone },
			{ principal: { userId }, timeZone: job.timeZone },
			{ ...(job.params as object), kind: job.kind } as ExportRequest,
		);
		// Building can take a while: read the state again before a file is stored.
		if (await isProtectedNow(userId)) throw new Error(PROTECTED_CODE);
		await storeFile(job, built);
	} catch (error) {
		await db.exportJob
			.updateMany({
				where: { id: jobId, userId },
				data: {
					status: "FAILED",
					error: messageOf(error),
					completedAt: new Date(),
				},
			})
			.catch(() => {});
	}
}
