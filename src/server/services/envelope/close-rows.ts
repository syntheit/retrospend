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
import type { MonthKey } from "@retrospend/domain/envelope/types";
import type { z } from "zod";
import {
	leftProjectsSchema,
	type MonthCloseSummary,
	monthCloseSummarySchema,
} from "~/lib/schemas/envelope";
import { Prisma } from "~prisma";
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

export type StoredLeft = z.infer<typeof leftProjectsSchema>;

/** `budget_book.leftProjects` of a row. */
export const leftProjectsOf = (stored: unknown): StoredLeft =>
	leftProjectsSchema.nullish().parse(stored) ?? {};

/** The column with one part new and the other as it was; null when nothing is left. */
export function withLeft(
	stored: unknown,
	part: StoredLeft,
): Prisma.JsonObject | null {
	const all = { ...leftProjectsOf(stored), ...part };
	const kept = Object.entries(all).filter(
		([, value]) => Object.keys(value ?? {}).length > 0,
	);
	return kept.length > 0 ? Object.fromEntries(kept) : null;
}

export async function storeLeft(
	tx: Tx,
	bookId: string,
	part: StoredLeft,
): Promise<void> {
	const book = await tx.budgetBook.findUnique({
		where: { id: bookId },
		select: { leftProjects: true },
	});
	await tx.budgetBook.updateMany({
		where: { id: bookId },
		data: {
			leftProjects: withLeft(book?.leftProjects, part) ?? Prisma.DbNull,
		},
	});
}

export function loadDirtyMarks(tx: Tx, bookId: string): Promise<DirtyMark[]> {
	return tx.budgetDirty.findMany({
		where: { bookId },
		select: { id: true, fromMonth: true, createdAt: true },
	});
}

export { pickCheckpoint } from "@retrospend/domain/envelope/checkpoint";
