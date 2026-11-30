/**
 * What the movement rules read, built the way the server builds it
 * (src/server/services/envelope/movement-state.ts): the book loaded from the
 * device's own rows through the one loader, then `computeBook` over that
 * input. Never `deviceMonthView`, which reads the current month only and so
 * has no next-month assigned or To assign gave.
 *
 * Reads through `db`, so over an overlay (`readOverlaid`) it counts the
 * device's own queued expenses and movements, and inside a write it sees the
 * rows the write just booked. The active budget snapshot supplies the frozen
 * values and the splits, as for every device budget read.
 */
import { computeBook } from "@retrospend/domain/envelope/engine";
import { loadBookFrom } from "@retrospend/domain/envelope/load-book";
import type { MovementSnapshot } from "@retrospend/domain/envelope/movement";
import type { Minor, MonthKey } from "@retrospend/domain/envelope/types";
import { storeBookSource } from "./budget-source";
import type { SealedFrozenSource } from "./frozen-sealed";
import type { Reader } from "./port";

export interface DeviceMovementState {
	/** What the domain rules read. */
	readonly snapshot: MovementSnapshot;
	/** To assign for the current month (the RC-5 answer's pool). */
	readonly toAssign: Minor;
	readonly bookId: string;
	readonly style: string;
	readonly paused: boolean;
	/** The first month of the book. */
	readonly startMonth: MonthKey;
	/** Everything else: the envelope that takes what no category claims. */
	readonly defaultEnvelopeId: string;
	/**
	 * Each envelope's target as the book values it: the amount in the book
	 * currency (null without a target or a rate) and whether a foreign target
	 * had no rate today. What a set-target answer reports after the write
	 * (the server reads the same two fields off the loaded book).
	 */
	readonly targets: ReadonlyMap<
		string,
		{ readonly inBook: Minor | null; readonly incomplete: boolean }
	>;
}

/**
 * The movement state of the book at `now`, or null when the device holds no
 * book. Throws BudgetUnreadable when the budget cannot be read (no block, a
 * value this app does not know): the caller decides what that means for a
 * write.
 */
export async function deviceMovementState(
	db: Reader,
	userId: string,
	now: Date,
	sealed?: SealedFrozenSource,
): Promise<DeviceMovementState | null> {
	const loaded = (
		await loadBookFrom(storeBookSource(db, { userId, sealed: sealed?.() }), {
			now,
		})
	)?.loaded;
	if (!loaded) return null;
	const state = computeBook(loaded.input);
	const row = (id: string, month: MonthKey) =>
		state.month(month).envelopes.get(id);
	const current = loaded.input.currentMonth;
	return {
		snapshot: {
			currency: loaded.book.currency,
			current,
			envelopes: loaded.book.envelopes.map((e) => ({
				id: e.id,
				archived: e.archived,
			})),
			left: (id, month) => row(id, month)?.left ?? 0,
			assigned: (id, month) => row(id, month)?.assigned ?? 0,
			poolAssigned: (month) => state.month(month).totals.assigned,
		},
		toAssign: state.toAssign(current).total,
		bookId: loaded.row.id,
		style: loaded.book.style,
		// Fail closed: a book that does not say it is not paused counts as paused.
		paused: loaded.book.paused !== false,
		startMonth: loaded.book.startMonth,
		defaultEnvelopeId: loaded.book.defaultEnvelopeId,
		targets: new Map(
			loaded.book.envelopes.map((e) => [
				e.id,
				{
					inBook: e.target ? e.target.amount : null,
					incomplete: e.targetIncomplete,
				},
			]),
		),
	};
}
