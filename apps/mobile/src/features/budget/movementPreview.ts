import type { MovementResult } from "./deviceMovements";
import type { BudgetPreview } from "./source";

// The device's own dry run of a movement (the engine's RC-5 answer: each
// moved envelope's Left before and after, To assign before and after) laid
// out as the preview the budget sheets already show, so BudgetChanges and the
// one-line preview read it like the server's. Every amount is the engine's;
// nothing is added or converted here.

/** The figure the pool is named by (the sheets word it from the book's style). */
const POOL_FIGURE = "budget.notPlannedYet";

export function previewOfMovement(result: MovementResult): BudgetPreview {
	const { before, after } = result.toAssign;
	const moved = before.minor !== after.minor;
	// The sheets never read `delta`; the engine does not answer one, so none is made up.
	const row = {
		id: POOL_FIGURE,
		currency: before.currency,
		before,
		after,
		figureAfter: [after],
	};
	return {
		changes: moved ? [row] : [],
		unchanged: [],
		unavailable: [],
		detail: { kind: "envelope.movement", result },
	} as unknown as BudgetPreview;
}
