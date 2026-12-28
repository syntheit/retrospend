/**
 * A book's closed months as the loader and the close service read them:
 * one query for the closes (summary, checkpoint, revision, acknowledgement,
 * late entries, recalculation) and one for the budget_dirty marks, and the
 * choice of the checkpoint a pass starts at (checkpoint.ts).
 */
import { monthCloseRecalcSchema } from "@retrospend/api-contract/budget";
import type {
	CloseRowCore,
	DirtyMark,
} from "@retrospend/domain/envelope/book-source";
import type { LeftProjects } from "@retrospend/domain/envelope/closed-projects";
import type { MonthKey } from "@retrospend/domain/envelope/types";
import type { z } from "zod";
import {
	leftProjectsSchema,
	type MonthCloseSummary,
	monthCloseSummarySchema,
} from "~/lib/schemas/envelope";
import type { Prisma } from "~prisma";
import { readCheckpoint, type StoredCheckpoint } from "./checkpoint";

type Tx = Prisma.TransactionClient;

export type Recalc = z.infer<typeof monthCloseRecalcSchema>;

export type { DirtyMark };

export interface CloseRow extends CloseRowCore {
	id: string;
	month: MonthKey;
	summary: MonthCloseSummary;
	checkpoint: StoredCheckpoint | null;
	revision: number;
	closedAt: Date;
	acknowledgedAt: Date | null;
	ackRevision: number | null;
	lateEntries: number;
	recalc: Recalc | null;
}

export async function loadCloseRows(
	tx: Tx,
	bookId: string,
): Promise<CloseRow[]> {
	const rows = await tx.monthClose.findMany({
		where: { bookId },
		orderBy: { month: "asc" },
	});
	return rows.map((r) => {
		const recalc = monthCloseRecalcSchema.safeParse(r.recalc);
		return {
			id: r.id,
			month: r.month,
			summary: monthCloseSummarySchema.parse(r.summary),
			checkpoint: readCheckpoint(r.checkpoint),
			revision: r.revision,
			closedAt: r.closedAt,
			acknowledgedAt: r.acknowledgedAt,
			ackRevision: r.ackRevision,
			lateEntries: r.lateEntries,
			recalc: recalc.success ? recalc.data : null,
		};
	});
}

/** `budget_book.leftProjects` as the loader reads it. A book an older phone sealed has no such column. */
export const leftProjectsOf = (stored: unknown): LeftProjects | null =>
	leftProjectsSchema.nullish().parse(stored) ?? null;

export function loadDirtyMarks(tx: Tx, bookId: string): Promise<DirtyMark[]> {
	return tx.budgetDirty.findMany({
		where: { bookId },
		select: { id: true, fromMonth: true, createdAt: true },
	});
}

export { pickCheckpoint } from "@retrospend/domain/envelope/checkpoint";
