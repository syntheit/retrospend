import type { BudgetReason } from "@retrospend/api-contract/errors";
import {
	EnvelopeError,
	type EnvelopeErrorCode,
} from "@retrospend/domain/envelope/errors";
import type { TRPC_ERROR_CODE_KEY } from "@trpc/server/rpc";

/**
 * How each engine error leaves a transport: the tRPC code the web has always
 * had, and the stable reason API v1 sends next to its usual `code` (contract 1.19.0). The one
 * owner: the tRPC procedure builder, the error formatter and the v1 problem
 * mapper all read it, so the two transports cannot disagree about a code. A
 * new EnvelopeErrorCode fails to compile until it is named here.
 */
export const ENVELOPE_REFUSAL = {
	NO_BOOK: { trpc: "NOT_FOUND", reason: "budget_no_book" },
	BOOK_EXISTS: { trpc: "CONFLICT", reason: "budget_book_exists" },
	MONTH_CLOSED: { trpc: "BAD_REQUEST", reason: "budget_month_closed" },
	OVER_CAP: { trpc: "BAD_REQUEST", reason: "budget_over_cap" },
	INVALID: { trpc: "BAD_REQUEST", reason: "budget_invalid" },
	NOT_FOUND: { trpc: "NOT_FOUND", reason: "budget_not_found" },
	ID_REUSED: { trpc: "CONFLICT", reason: "budget_id_reused" },
	ALREADY_UNDONE: { trpc: "CONFLICT", reason: "budget_already_undone" },
	DRAFT_OPEN: { trpc: "CONFLICT", reason: "budget_draft_open" },
	BOOK_IN_USE: { trpc: "CONFLICT", reason: "budget_book_in_use" },
} as const satisfies Record<
	EnvelopeErrorCode,
	{ trpc: TRPC_ERROR_CODE_KEY; reason: BudgetReason }
>;

/**
 * The engine errors an undo token's apply or preview answers as 409: the
 * token's input is signed by the server, so a refusal like these is the state
 * having moved on. Missing rows stay 404, a closed month or a cap stays 400.
 * Only INVALID changes its reason (to `budget_undo_stale`); the others are 409
 * already.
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

/** The reason the engine error leaves with, as a stale undo or not. */
export function reasonOf(code: EnvelopeErrorCode, stale = false) {
	return stale && code === "INVALID"
		? ("budget_undo_stale" as const)
		: ENVELOPE_REFUSAL[code].reason;
}

/** What an error is or wraps (tRPC puts what a procedure threw in `cause`), as a budget refusal. */
export function envelopeRefusalOf(error: unknown): {
	envelope: EnvelopeError;
	reason: BudgetReason;
} | null {
	const cause = (error as { cause?: unknown } | null)?.cause;
	for (const e of [error, cause]) {
		if (e instanceof StaleUndoError)
			return {
				envelope: e.envelope,
				reason: reasonOf(e.envelope.code, true),
			};
		if (e instanceof EnvelopeError)
			return { envelope: e, reason: reasonOf(e.code) };
	}
	return null;
}
