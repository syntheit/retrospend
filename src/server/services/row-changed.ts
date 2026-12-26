import type { ProblemCode } from "@retrospend/api-contract/errors";
import { TRPCError } from "@trpc/server";

const MESSAGES = {
	expense_changed: "This expense changed since you read it",
	account_changed: "This account changed since you read it",
} satisfies Partial<Record<ProblemCode, string>>;

/** A web write that names the row it was made on, once that row is a newer one: nothing was written. The web reads `problem` (error-formatter.ts). */
export class RowChangedError extends TRPCError {
	constructor(readonly problem: keyof typeof MESSAGES) {
		super({ code: "CONFLICT", message: MESSAGES[problem] });
	}
}
