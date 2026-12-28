/**
 * Closing months and keeping closed months honest (SPEC §5.5, B3, B7),
 * under the book's lock (month-close.service.ts calls this):
 *
 * - New closes: each open month before today's gets its summary and its
 *   checkpoint (SPEC §5.13).
 * - Revisions: a budget_dirty mark at or before the last closed month means
 *   a row in a closed month changed. Every close from the mark on is
 *   recomputed. A close whose numbers moved:
 *   - inside its late window (7 days after the month ended, C17) has its
 *     summary updated in place and counts its late entries; no item;
 *   - after the window (C16) gets a new revision and the change's effect on
 *     today's numbers (each envelope's Left and To assign, before and
 *     after), which raises one "Month changed after it closed" item for the
 *     whole change.
 *   Checkpoints from the mark on are rewritten whether or not the numbers
 *   moved.
 *
 * "Today before the change" is the stale checkpoint of the last closed month
 * run forward over today's rows: the rows of the open months are the same
 * on both sides, so the difference is what the closed months changed.
 */
import { randomUUID } from "node:crypto";
import { addMonths } from "@retrospend/domain/envelope/calendar";
import {
	type ChangeDay,
	lateOnly,
	reviseCloses,
} from "@retrospend/domain/envelope/close-revise";
import {
	type BookState,
	computeBook,
} from "@retrospend/domain/envelope/engine";
import {
	closeCheckpoint,
	closeSummary,
	type MonthCloseSummary,
} from "@retrospend/domain/envelope/month-close";
import { isoDateIn, startDayFor } from "@retrospend/domain/envelope/months";
import type { MonthKey } from "@retrospend/domain/envelope/types";
import type { Prisma } from "~prisma";
import type { StoredCheckpoint } from "./checkpoint";
import type { CloseRow } from "./close-rows";
import type { ProjectsAt } from "./closed-projects.service";
import { type LoadedBook, loadBook, monthStartInstant } from "./inputs";

type Tx = Prisma.TransactionClient;

export interface ReviseRequest {
	/** Recompute closes from this month on (0 = the book's start); null: none. */
	reviseFrom: MonthKey | null;
	/** Months to close, oldest first. */
	open: readonly MonthKey[];
	/** The changes behind the revision (their marks): each is judged against the window on the day it was made. */
	changes?: ReadonlyArray<{ fromMonth: MonthKey; createdAt: Date }>;
	/** Where the projects of a month count, from the fill-in that ran before this. */
	projectsAt: ProjectsAt | null;
}

export interface ReviseResult {
	closed: MonthKey[];
	/** Closes updated in place inside their late window. */
	late: MonthKey[];
	/** Closes given a new revision. */
	revised: MonthKey[];
}

interface Ctx {
	tx: Tx;
	loaded: LoadedBook;
	state: BookState;
	now: Date;
	projectsAt: ProjectsAt | null;
	/** Each change with the book-zone day it was made (none: a backfill, judged today). */
	changes: readonly ChangeDay[];
}

function summaryOf(c: Ctx, month: MonthKey): MonthCloseSummary {
	return closeSummary({
		input: c.loaded.input,
		state: c.state,
		month,
		currency: c.loaded.book.currency,
		events: c.loaded.splits.events,
		projects: c.projectsAt?.(month) ?? {},
	});
}

function checkpointOf(c: Ctx, month: MonthKey): StoredCheckpoint {
	return closeCheckpoint(c.loaded, c.state, month);
}

/**
 * Own rows dated in `month` added after it closed ("Includes 3 late
 * expenses"). Edits are not entries, so a renamed row never counts.
 */
async function lateCount(c: Ctx, row: CloseRow): Promise<number> {
	const zone = c.loaded.row.timeZone;
	const at = (m: MonthKey) =>
		monthStartInstant(m, startDayFor(m, c.loaded.periods), zone);
	return c.tx.expense.count({
		where: {
			userId: c.loaded.row.createdById,
			date: { gte: at(row.month), lt: at(addMonths(row.month, 1)) },
			createdAt: { gt: row.closedAt },
		},
	});
}

async function revise(
	c: Ctx,
	rows: readonly CloseRow[],
	from: MonthKey,
): Promise<Pick<ReviseResult, "late" | "revised">> {
	const verdicts = reviseCloses({
		closes: rows,
		from,
		summaryOf: (month) => summaryOf(c, month),
		checkpointOf: (month) => checkpointOf(c, month),
		isLate: (r) =>
			lateOnly(
				{
					periods: c.loaded.periods,
					today: c.loaded.today,
					changes: c.changes,
				},
				r.month,
			),
		effect: {
			input: c.loaded.input,
			state: c.state,
			changeId: randomUUID(),
			at: c.now.toISOString(),
		},
	});
	const out = { late: [] as MonthKey[], revised: [] as MonthKey[] };
	for (const v of verdicts) {
		const r = v.close;
		// The stored JSON's type (plain JSON, so Prisma accepts it); the domain's has the same shape.
		const checkpoint: StoredCheckpoint = v.checkpoint;
		const data: Prisma.MonthCloseUpdateInput = { checkpoint };
		if (v.kind === "late") {
			data.summary = v.summary;
			data.lateEntries = await lateCount(c, r);
			out.late.push(r.month);
		} else if (v.kind === "revised") {
			data.summary = v.summary;
			data.revision = r.revision + 1;
			if (v.recalc) data.recalc = v.recalc;
			out.revised.push(r.month);
		}
		await c.tx.monthClose.update({ where: { id: r.id }, data });
	}
	return out;
}

/** Closes the open months and revises changed ones; the caller holds the book lock. */
export async function closeAndRevise(
	tx: Tx,
	userId: string,
	now: Date,
	req: ReviseRequest,
	rows: readonly CloseRow[],
): Promise<ReviseResult> {
	const firstOpen = req.open[0] ?? Number.POSITIVE_INFINITY;
	const needFrom = Math.min(
		req.reviseFrom ?? Number.POSITIVE_INFINITY,
		firstOpen,
	);
	const loaded = await loadBook(tx, userId, {
		now,
		needFrom: Math.max(needFrom, 0),
	});
	if (!loaded) return { closed: [], late: [], revised: [] };
	const c: Ctx = {
		tx,
		loaded,
		state: computeBook(loaded.input),
		now,
		projectsAt: req.projectsAt,
		changes: (req.changes ?? []).map((ch) => ({
			fromMonth: ch.fromMonth,
			day: isoDateIn(ch.createdAt, loaded.row.timeZone),
		})),
	};
	const changed =
		req.reviseFrom === null
			? { late: [], revised: [] }
			: await revise(
					c,
					rows,
					Math.max(req.reviseFrom, loaded.input.startMonth),
				);
	if (req.open.length > 0)
		await tx.monthClose.createMany({
			data: req.open.map((month) => ({
				bookId: loaded.row.id,
				month,
				mode: "AUTO" as const,
				summary: summaryOf(c, month),
				checkpoint: checkpointOf(c, month),
			})),
			skipDuplicates: true,
		});
	return { closed: [...req.open], ...changed };
}
