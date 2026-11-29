import type { EnvelopeEditResult } from "./deviceEnvelopeEdits";
import type { BudgetPreview } from "./source";

// The device's own dry run of a set-target, rename or regroup (the engine's
// answer rows) laid out as the preview the budget sheets already show. Every
// amount is the engine's. A target and a rename move no money, so the answer
// names none; only an update's pool (To assign before and after) is a figure,
// and it is shown when it moved. Nothing is added or converted here.

/** The figure the pool is named by (the sheets word it from the book's style). */
const POOL_FIGURE = "budget.notPlannedYet";

export function previewOfEnvelopeEdit(
	result: EnvelopeEditResult,
): BudgetPreview {
	const pool = "toAssign" in result ? result.toAssign : null;
	const moved = pool !== null && pool.before.minor !== pool.after.minor;
	const row = pool && {
		id: POOL_FIGURE,
		currency: pool.before.currency,
		before: pool.before,
		after: pool.after,
		figureAfter: [pool.after],
	};
	return {
		changes: moved && row ? [row] : [],
		unchanged: [],
		unavailable: [],
		detail: { kind: "envelope.edit", result },
	} as unknown as BudgetPreview;
}
