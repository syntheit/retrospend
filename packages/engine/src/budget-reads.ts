/**
 * What a device write may ask of the budget: whether it can be read at all,
 * the personal book (the one the server's recordWealthMove writes a move's
 * budget side into) and what the movement rules read of it. Read only; a
 * pull and the writes' own rows are the only things that change them.
 */
import { type BudgetStatus, budgetStatus } from "./budget-gate";
import type { SealedFrozenSource } from "./frozen-sealed";
import { deviceMovementState } from "./movement-snapshot";
import type { Reader, TableRows } from "./port";

export function budgetReads(r: Reader) {
	return {
		/** "ready" only when the figures read; "none" and "stale" both mean the device cannot see the whole budget. */
		status: (): BudgetStatus => budgetStatus(r),
		/** The personal book the device holds, or none. */
		book: (): TableRows["budgetBooks"] | undefined => r.list("budgetBooks")[0],
		/** What the movement rules read, as of `now` and of the rows the reader holds (inside a write, the rows it has booked). */
		movementState: (
			userId: string,
			now: Date,
			sealed?: SealedFrozenSource,
		) => deviceMovementState(r, userId, now, sealed),
	};
}
