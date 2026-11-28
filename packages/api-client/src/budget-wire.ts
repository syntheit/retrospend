import { ORPCError } from "@orpc/client";
import {
	BUDGET_PROBLEM_CODES,
	type BudgetProblemCode,
	type Problem,
} from "@retrospend/api-contract/errors";

// What a refused budget write says (contract 1.19.0): the engine's stable
// problem code and, for a cap, what the source envelope holds. A queued write
// is parked on the code, never on the sentence. Here, next to the client, so
// the phone's sender and the server's tests read the same fields.

/** A refused budget write: the stable code, and `availableMinor` on budget_over_cap only. */
export type BudgetRefusal =
	| { code: Exclude<BudgetProblemCode, "budget_over_cap"> }
	| { code: "budget_over_cap"; availableMinor?: number };

const CODES: readonly string[] = BUDGET_PROBLEM_CODES;

/**
 * The budget refusal an error from the client carries, or null when it is not
 * one (a network failure, another problem, a server before 1.19.0 that answers
 * bad_request). `availableMinor` is read only as an integer of a cap refusal.
 */
export function budgetRefusalOf(error: unknown): BudgetRefusal | null {
	if (!(error instanceof ORPCError) || !CODES.includes(error.code)) return null;
	const code = error.code as BudgetProblemCode;
	if (code !== "budget_over_cap") return { code } as BudgetRefusal;
	const available = (error.data as Partial<Problem> | undefined)
		?.availableMinor;
	return Number.isInteger(available)
		? { code, availableMinor: available }
		: { code };
}
