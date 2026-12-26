import { useHasBudget } from "@/features/budget/usePoolName";
import type { FigureDiff } from "./figures";

/**
 * Which of the figures a dry run could not read are said as unknown. A server
 * of before 2026-12-26 (all of them say 0.5.0) also sends a budget figure as
 * nothing on both sides when there is no budget; a newer one only when a rate
 * is missing. So the phone asks whether there is a budget, and says nothing of
 * it as long as it cannot tell: no word is better than a false one for
 * everybody without a budget.
 */
export function useIsUnknown(
	unavailable: FigureDiff["unavailable"] = [],
): (id: string) => boolean {
	const blank = unavailable
		.filter((u) => /^budget\./.test(u.id) && !u.before && !u.after)
		.map((u) => u.id);
	const hasBudget = useHasBudget(blank.length > 0);
	return (id) => hasBudget || !blank.includes(id);
}
