import type { Money } from "@retrospend/domain/money-minor";
import type { EnvelopeEditView, TargetFigure } from "@retrospend/engine/device";
import type { EnvelopeEditResult } from "./deviceEnvelopeEdits";
import { POOL_FIGURE } from "./movementPreview";
import type { BudgetPreview } from "./source";

// The device's own dry run of a set-target, rename or regroup, laid out as the
// preview the budget sheets already show. Every amount and name is the
// engine's: the answer rows (the same as the server's) say what was renamed or
// regrouped, and the engine's view (the month view before and after the
// booking) says the envelope's target, what it still needs and what the bills
// still need. Nothing is added, converted or worded here; BudgetChanges words
// the lines.

/** One thing the edit changes that is not a figure the preview's lists carry. */
export type EditLine =
	| { kind: "target"; before: TargetFigure; after: TargetFigure }
	| { kind: "need" | "billsShort"; before: Money; after: Money }
	| { kind: "name"; before: string; after: string }
	/** Group ids; null is no group. */
	| { kind: "group"; before: string | null; after: string | null };

const sameMoney = (a: Money, b: Money) => a.minor === b.minor;
const sameTarget = (a: TargetFigure, b: TargetFigure) =>
	a.kind === b.kind &&
	a.mode === b.mode &&
	a.dueDate === b.dueDate &&
	(a.amount === null || b.amount === null
		? a.amount === b.amount
		: sameMoney(a.amount, b.amount));

/** The lines an edit's answer and view say changed; none when the edit changes nothing the sheet can show. */
export function editLinesOf(
	result: EnvelopeEditResult,
	view: EnvelopeEditView,
): EditLine[] {
	const lines: EditLine[] = [];
	if (
		!("toAssign" in result) &&
		!sameTarget(view.target.before, view.target.after)
	)
		lines.push({ kind: "target", ...view.target });
	if ("toAssign" in result) {
		if (result.renamed)
			lines.push({
				kind: "name",
				before: result.renamed.from,
				after: result.renamed.to,
			});
		if (result.group)
			lines.push({
				kind: "group",
				before: result.group.from,
				after: result.group.to,
			});
	}
	// A foreign target with no rate has no need to show (the figure is 0 and flagged).
	if (!view.incomplete && !sameMoney(view.need.before, view.need.after))
		lines.push({ kind: "need", ...view.need });
	if (!sameMoney(view.billsShort.before, view.billsShort.after))
		lines.push({ kind: "billsShort", ...view.billsShort });
	return lines;
}

/** The envelope and the lines of a preview made by `previewOfEnvelopeEdit`, or none. */
export function editIn(preview: BudgetPreview | null): {
	envelopeId: string | null;
	lines: EditLine[];
} {
	const detail = preview?.detail;
	if (detail?.kind !== "envelope.edit" || !Array.isArray(detail.lines))
		return { envelopeId: null, lines: [] };
	return {
		envelopeId:
			typeof detail.envelopeId === "string" ? detail.envelopeId : null,
		lines: detail.lines as EditLine[],
	};
}

/** An edit that changes nothing: the block says so. */
export const previewOfNoEdit = (): BudgetPreview => ({
	changes: [],
	unchanged: [],
	unavailable: [],
	detail: { kind: "envelope.edit", lines: [] },
});

export function previewOfEnvelopeEdit(
	result: EnvelopeEditResult,
	view: EnvelopeEditView,
): BudgetPreview {
	// An update reports the pool; it never moves for a rename or a regroup, but if it did it is a figure.
	const pool = "toAssign" in result ? result.toAssign : null;
	const row = pool && {
		id: POOL_FIGURE,
		currency: pool.before.currency,
		before: pool.before,
		after: pool.after,
		figureAfter: [pool.after],
	};
	const moved = pool !== null && !sameMoney(pool.before, pool.after);
	return {
		changes: moved && row ? [row] : [],
		unchanged: [],
		unavailable: [],
		detail: {
			kind: "envelope.edit",
			envelopeId: view.envelopeId,
			lines: editLinesOf(result, view),
		},
	};
}
