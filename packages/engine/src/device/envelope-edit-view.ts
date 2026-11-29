import type { MonthViewDto } from "@retrospend/domain/envelope/dto";
import type { EditMoney } from "../envelope-edit-local";

// What a set-target, rename or regroup changes in the budget's own view, for
// the sheet's dry run: the envelope's target and need, and what the Bills
// group still needs, before and after the booking. Read off the device's month
// view (the same `computeBook` the month read uses) over the rows before and
// after the write, inside the booking's own transaction, so the dry run is
// what the booking does by construction. Nothing is computed here: each figure
// is a field of the view. The device's answer rows (the same as the server's)
// are untouched; this travels beside them.

/** An envelope's target as the month view shows it. */
export interface TargetFigure {
	readonly kind: "NONE" | "MONTHLY" | "BILL" | "SAVINGS";
	/** This month's amount (a bill's cycle, a goal) in the book currency; null with no target or no rate. */
	readonly amount: EditMoney | null;
	/** A monthly target's mode; null for the others. */
	readonly mode: "REFILL" | "SET_ASIDE" | null;
	/** A bill's due day; null for the others. */
	readonly dueDate: string | null;
}

export interface EnvelopeEditView {
	readonly envelopeId: string;
	readonly target: {
		readonly before: TargetFigure;
		readonly after: TargetFigure;
	};
	/** What the envelope's target still needs this month (0 without one). */
	readonly need: { readonly before: EditMoney; readonly after: EditMoney };
	/** What the bills still need (the verdict's figure). */
	readonly billsShort: {
		readonly before: EditMoney;
		readonly after: EditMoney;
	};
	/** A foreign target had no rate on a side: the need there is 0 and not real. */
	readonly incomplete: boolean;
}

const rowOf = (dto: MonthViewDto, envelopeId: string) =>
	dto.groups.flatMap((g) => g.envelopes).find((e) => e.id === envelopeId);

function figureOf(dto: MonthViewDto, envelopeId: string) {
	const row = rowOf(dto, envelopeId);
	if (!row) return null;
	return {
		target: {
			kind: row.target ? row.target.kind : "NONE",
			amount: row.target?.amount ?? null,
			mode: row.target?.mode ?? null,
			dueDate: row.target?.dueDate ?? null,
		} satisfies TargetFigure,
		need: row.target?.need ?? { minor: 0, currency: dto.book.currency },
		billsShort: dto.verdict.billsShort,
		incomplete: row.target?.incomplete ?? false,
	};
}

/** The change `after` makes to `before` for `envelopeId`; null when either month view cannot say. */
export function viewOfEdit(
	before: MonthViewDto | null,
	after: MonthViewDto | null,
	envelopeId: string,
): EnvelopeEditView | null {
	if (!before || !after) return null;
	const was = figureOf(before, envelopeId);
	const now = figureOf(after, envelopeId);
	if (!was || !now) return null;
	return {
		envelopeId,
		target: { before: was.target, after: now.target },
		need: { before: was.need, after: now.need },
		billsShort: { before: was.billsShort, after: now.billsShort },
		incomplete: was.incomplete || now.incomplete,
	};
}
