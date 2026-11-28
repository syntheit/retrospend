import { ORPCError } from "@orpc/client";
import {
	BUDGET_REASONS,
	type BudgetReason,
	type Problem,
} from "@retrospend/api-contract/errors";

// What a refused budget write says (contract 1.19.0): the stable `reason` on
// the problem body (its `code` stays bad_request, not_found or conflict) and,
// for a cap, what the source envelope holds. A queued write is parked on the
// reason, never on the sentence. Here, next to the client, so the phone's
// sender and the server's tests read the same fields.

/** A refused budget write: the stable reason, and `availableMinor` on budget_over_cap only. */
export type BudgetRefusal =
	| { reason: Exclude<BudgetReason, "budget_over_cap"> }
	| { reason: "budget_over_cap"; availableMinor?: number };

const REASONS: readonly unknown[] = BUDGET_REASONS;

/**
 * The budget refusal an error from the client carries, or null when it is not
 * one (a network failure, another problem, a server before 1.19.0 that sends
 * `code` alone). `availableMinor` is read only as an integer of a cap refusal.
 */
export function budgetRefusalOf(error: unknown): BudgetRefusal | null {
	if (!(error instanceof ORPCError)) return null;
	const data = error.data as Partial<Problem> | undefined;
	if (!REASONS.includes(data?.reason)) return null;
	const reason = data?.reason as BudgetReason;
	if (reason !== "budget_over_cap") return { reason } as BudgetRefusal;
	const available = data?.availableMinor;
	return Number.isInteger(available)
		? { reason, availableMinor: available }
		: { reason };
}
