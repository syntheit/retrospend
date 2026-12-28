import { isMoney, type Money } from "@retrospend/domain/money-minor";
import { ENVELOPE_LEFT, figureLines } from "@/features/write/figures";
import type { BudgetPreview } from "./source";

// What a budget write would change, from the server's own dry run of it (the
// preview twin runs the real write and rolls it back). The envelopes a write
// moved come from the answer it would give; every figure comes from the
// preview's own lists (figures.ts).

export interface EnvelopeMove {
	id: string;
	before: Money;
	after: Money;
}

/** The envelopes a write moved, with their Left before and after, when the answer lists them. */
export function envelopeMoves(preview: BudgetPreview): EnvelopeMove[] {
	const detail = preview.detail as
		| {
				result?: {
					envelopes?: unknown;
					movement?: { envelopes?: unknown } | null;
				};
		  }
		| undefined;
	// Rules and drafts answer their movement one level down.
	const list = detail?.result?.envelopes ?? detail?.result?.movement?.envelopes;
	if (!Array.isArray(list)) return [];
	return list.flatMap((row) => {
		const r = row as { id?: unknown; before?: unknown; after?: unknown };
		return typeof r.id === "string" && isMoney(r.before) && isMoney(r.after)
			? [{ id: r.id, before: r.before, after: r.after }]
			: [];
	});
}

/** Figure ids the envelope lines already say: not repeated once they are listed. */
export function hiddenFor(moves: readonly EnvelopeMove[]): string[] {
	return moves.length > 0 ? [ENVELOPE_LEFT] : [];
}

/** Whether the dry run says the write would do anything at all. */
export function changesAnything(preview: BudgetPreview): boolean {
	const moves = envelopeMoves(preview);
	return (
		moves.some((e) => e.before.minor !== e.after.minor) ||
		figureLines(preview, hiddenFor(moves)).changes.length > 0
	);
}

/** Whether the write says it leaves closed months as they are (a combine; a server older than contract 1.29.0 says nothing). */
export const keepsClosedMonths = (preview: BudgetPreview | null): boolean =>
	(preview?.detail as { result?: { closedMonths?: unknown } } | undefined)
		?.result?.closedMonths === "kept";
