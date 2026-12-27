import type { LeftToSpendDto, MoneyDto, VerdictDto } from "./dto";

// Which line Home says about the month's budget, and the server's figures that
// belong to it: the one rule for the web's glance line and the phone's budget
// card. No words and no new figures; each client words the answer.

export type GlanceBudgetLine =
	| { kind: "overPlan"; over: MoneyDto }
	| {
			/**
			 * "limitsLeft": a Limits book, every figure from the limits.
			 * "overAssigned": To assign is below zero and nothing is over; the
			 * month's figures still stand beside it.
			 */
			kind: "left" | "limitsLeft" | "overAssigned";
			left: MoneyDto;
			perDay: MoneyDto;
			daysLeft: number;
			/** What `spent` is out of: the same pool as `left`. */
			total: MoneyDto;
			spent: MoneyDto;
			faster: boolean;
	  };

export function glanceBudgetLine({
	verdict,
	leftToSpend,
}: {
	verdict: Pick<
		VerdictDto,
		"style" | "state" | "over" | "perDay" | "daysLeft" | "limits"
	> & { lead: Pick<VerdictDto["lead"], "amount"> };
	leftToSpend: LeftToSpendDto;
}): GlanceBudgetLine {
	// A Limits book has no spending pool: its line reads the limits (the
	// verdict), not Left to spend, which would add the hidden To assign.
	const limits = verdict.style === "LIMITS";
	const over = limits ? verdict.over : leftToSpend.over;
	if (over.minor > 0) return { kind: "overPlan", over };
	// Over, by the month's money or by what was given out, says that instead.
	const isOver =
		verdict.state === "OVER_ASSIGNED" || verdict.state === "OVER_BUDGET";
	const faster = verdict.state === "FASTER_THAN_PLANNED";
	if (limits)
		return {
			kind: "limitsLeft",
			left: verdict.lead.amount,
			perDay: verdict.perDay,
			daysLeft: verdict.daysLeft,
			total: verdict.limits?.limit ?? leftToSpend.assigned,
			spent: verdict.limits?.spent ?? leftToSpend.spent,
			faster,
		};
	return {
		kind: verdict.state === "OVER_ASSIGNED" ? "overAssigned" : "left",
		left: leftToSpend.left,
		perDay: leftToSpend.perDay,
		daysLeft: leftToSpend.daysLeft,
		total: leftToSpend.assigned,
		spent: leftToSpend.spent,
		faster: !isOver && (faster || leftToSpend.fasterThanPlanned),
	};
}
