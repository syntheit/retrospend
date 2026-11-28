import type { BudgetProblemCode } from "@retrospend/api-contract/errors";
import {
	EnvelopeError,
	type EnvelopeErrorCode,
} from "@retrospend/domain/envelope/errors";
import type { TRPC_ERROR_CODE_KEY } from "@trpc/server/rpc";

/**
 * How each engine error leaves a transport: the tRPC code the web has always
 * had, and the stable problem code API v1 sends (contract 1.19.0). The one
 * owner: the tRPC procedure builder, the error formatter and the v1 problem
 * mapper all read it, so the two transports cannot disagree about a code. A
 * new EnvelopeErrorCode fails to compile until it is named here.
 */
export const ENVELOPE_REFUSAL = {
	NO_BOOK: { trpc: "NOT_FOUND", problem: "budget_no_book" },
	BOOK_EXISTS: { trpc: "CONFLICT", problem: "budget_book_exists" },
	MONTH_CLOSED: { trpc: "BAD_REQUEST", problem: "budget_month_closed" },
	OVER_CAP: { trpc: "BAD_REQUEST", problem: "budget_over_cap" },
	INVALID: { trpc: "BAD_REQUEST", problem: "budget_invalid" },
	NOT_FOUND: { trpc: "NOT_FOUND", problem: "budget_not_found" },
	ID_REUSED: { trpc: "CONFLICT", problem: "budget_id_reused" },
	ALREADY_UNDONE: { trpc: "CONFLICT", problem: "budget_already_undone" },
	DRAFT_OPEN: { trpc: "CONFLICT", problem: "budget_draft_open" },
	BOOK_IN_USE: { trpc: "CONFLICT", problem: "budget_book_in_use" },
} as const satisfies Record<
	EnvelopeErrorCode,
	{ trpc: TRPC_ERROR_CODE_KEY; problem: BudgetProblemCode }
>;

/**
 * The engine errors an undo token's apply or preview answers as 409: the
 * token's input is signed by the server, so a refusal like these is the state
 * having moved on. Missing rows stay 404, a closed month or a cap stays 400.
 * Only INVALID changes its problem code (to `budget_undo_stale`, since a code
 * has one status); the others are 409 already.
 */
export const STALE_UNDO: ReadonlySet<EnvelopeErrorCode> = new Set([
	"ALREADY_UNDONE",
	"ID_REUSED",
	"INVALID",
	"BOOK_EXISTS",
	"BOOK_IN_USE",
]);

/** An engine error answered as a stale undo (v1 only: api-v1/stale.ts throws it as a CONFLICT's cause). */
export class StaleUndoError extends Error {
	constructor(readonly envelope: EnvelopeError) {
		super(envelope.message);
		this.name = "StaleUndoError";
	}
}

/** The problem code the engine error leaves v1 with, as a stale undo or not. */
export function problemOf(code: EnvelopeErrorCode, stale = false) {
	return stale && code === "INVALID"
		? ("budget_undo_stale" as const)
		: ENVELOPE_REFUSAL[code].problem;
}

/** What an error is or wraps (tRPC puts what a procedure threw in `cause`), as a budget refusal. */
export function envelopeRefusalOf(error: unknown): {
	envelope: EnvelopeError;
	problem: BudgetProblemCode;
} | null {
	const cause = (error as { cause?: unknown } | null)?.cause;
	for (const e of [error, cause]) {
		if (e instanceof StaleUndoError)
			return {
				envelope: e.envelope,
				problem: problemOf(e.envelope.code, true),
			};
		if (e instanceof EnvelopeError)
			return { envelope: e, problem: problemOf(e.code) };
	}
	return null;
}
