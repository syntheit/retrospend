/**
 * Keeping closed months honest (SPEC §5.5, B3, B7), the pure rules the
 * server's reviser (server/services/envelope/month-revise.ts) and a device's
 * close (engine book-close.ts) both run:
 *
 * - the late window: a change inside the 7 days after a month ended updates
 *   its summary in place (C17); one after the window means a revision (C16);
 * - which closes a recomputation moved, and what each is given.
 *
 * Pure: no clock, no storage, no random ids. The caller passes the change
 * days, the recomputed summaries and checkpoints, and the ids and times.
 */
import { addDays } from "./calendar";
import { type StoredCheckpoint, sameCheckpoint } from "./checkpoint";
import type { BookState, EngineInput } from "./engine";
import {
	effectToday,
	type MonthCloseSummary,
	type Recalc,
	summaryDiffers,
} from "./month-close";
import { type MonthBoundary, monthRange } from "./months";
import type { IsoDate, MonthKey } from "./types";

/** Days after a month's last day during which changes update its summary in place (C17). */
export const LATE_WINDOW_DAYS = 7;

/**
 * The most marks a book holds before they collapse into one (the server's
 * `budget_dirty_add` trigger, `n >= 20` before the insert; a test reads the
 * migration and holds the two equal).
 */
export const MARK_COLLAPSE_AT = 20;

/** Whether a change made on `changedOn` (book-zone day) falls in `month`'s late window. */
export function inLateWindow(
	periods: readonly MonthBoundary[],
	month: MonthKey,
	changedOn: IsoDate,
): boolean {
	return changedOn <= addDays(monthRange(month, periods).to, LATE_WINDOW_DAYS);
}

/** A change that reached closed months: from the month its rows were in, made on this book-zone day. */
export interface ChangeDay {
	fromMonth: MonthKey;
	day: IsoDate;
	/** Epoch ms it was made at; only a device has it (see `closedAt`). */
	madeAt?: number;
}

/**
 * Every change that reached `month` was made inside its late window: then the
 * summary is updated in place. One change after the window means a revision.
 * With no change on record (a backfill), `today` decides.
 *
 * `closedAt` (epoch ms, a device's): a change made before the close itself
 * predates it, so the close only missed it and it folds in place whatever the
 * window. The server never has one: it closes from every row it holds.
 */
export function lateOnly(
	p: {
		periods: readonly MonthBoundary[];
		today: IsoDate;
		changes: readonly ChangeDay[];
	},
	month: MonthKey,
	closedAt?: number,
): boolean {
	const reached = p.changes.filter((c) => c.fromMonth <= month);
	if (reached.length === 0) return inLateWindow(p.periods, month, p.today);
	return reached.every(
		(c) =>
			inLateWindow(p.periods, month, c.day) ||
			(closedAt !== undefined && c.madeAt !== undefined && c.madeAt < closedAt),
	);
}

/** What a recomputation decided for one close. */
export interface CloseVerdict<C> {
	close: C;
	/** The recomputed summary (the stored one when nothing moved). */
	summary: MonthCloseSummary;
	checkpoint: StoredCheckpoint;
	/**
	 * `late`: the numbers moved inside the window, updated in place, no item.
	 * `revised`: moved after it, revision + 1 with the recalculation.
	 * `same`: the numbers did not move (the checkpoint may still be rewritten).
	 */
	kind: "late" | "revised" | "same";
	/** What the change did to today's numbers; set on every revised close of one run. */
	recalc: Recalc | null;
	/** The checkpoint differs from the stored one (or there is none). */
	checkpointMoved: boolean;
}

/**
 * Recomputes the closes from `from` on: which numbers moved, whether each
 * move is late, and the recalculation a revision after the window carries.
 * `closes` is every close of the book, oldest first (the last one's stored
 * checkpoint is the stale one "today before the change" runs forward from).
 */
export function reviseCloses<
	C extends {
		month: MonthKey;
		summary: MonthCloseSummary;
		checkpoint: StoredCheckpoint | null;
	},
>(p: {
	closes: readonly C[];
	from: MonthKey;
	summaryOf: (month: MonthKey) => MonthCloseSummary;
	checkpointOf: (month: MonthKey) => StoredCheckpoint;
	isLate: (close: C) => boolean;
	effect: {
		input: EngineInput;
		state: BookState;
		changeId: string;
		at: string;
	};
}): Array<CloseVerdict<C>> {
	const changed = p.closes
		.filter((c) => c.month >= p.from)
		.map((close) => {
			const next = p.summaryOf(close.month);
			return { close, next, moved: summaryDiffers(close.summary, next) };
		});
	const after = changed.filter((x) => x.moved && !p.isLate(x.close));
	const recalc =
		after.length > 0
			? effectToday({
					input: p.effect.input,
					state: p.effect.state,
					stale: p.closes.at(-1)?.checkpoint ?? null,
					earliestMonth: after[0]?.close.month ?? p.from,
					changeId: p.effect.changeId,
					at: p.effect.at,
				})
			: null;
	return changed.map(({ close, next, moved }) => {
		const checkpoint = p.checkpointOf(close.month);
		const checkpointMoved = !sameCheckpoint(close.checkpoint, checkpoint);
		if (!moved)
			return {
				close,
				summary: close.summary,
				checkpoint,
				kind: "same",
				recalc: null,
				checkpointMoved,
			};
		return {
			close,
			summary: next,
			checkpoint,
			kind: p.isLate(close) ? "late" : "revised",
			recalc: p.isLate(close) ? null : recalc,
			checkpointMoved,
		};
	});
}
