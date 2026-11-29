/**
 * Domain errors of the envelope services (build plan 02 §5.1). Services know
 * nothing about tRPC; the router maps `code` to a transport status in one
 * place, and /api/v1 maps the same codes to problem+json.
 */
import type { Minor } from "./types";

export type EnvelopeErrorCode =
	| "NO_BOOK"
	| "BOOK_EXISTS"
	| "MONTH_CLOSED"
	| "OVER_CAP"
	| "INVALID"
	| "NOT_FOUND"
	| "ID_REUSED"
	| "ALREADY_UNDONE"
	/** A new plan while another plan is open for its month. */
	| "DRAFT_OPEN"
	/** Taking back a set-up after the budget holds work of its own. */
	| "BOOK_IN_USE"
	/** A write that named the version it read, and the envelope has another now (or is gone). Nothing was written. */
	| "ENVELOPE_CHANGED"
	/** Undoing an edit while a newer edit of the same envelope is not undone yet. */
	| "UNDO_NEWER_FIRST";

export class EnvelopeError extends Error {
	constructor(
		readonly code: EnvelopeErrorCode,
		message: string,
		/** OVER_CAP: the most the source envelope holds (S15). */
		readonly availableMinor?: Minor,
	) {
		super(message);
		this.name = "EnvelopeError";
	}
}

/**
 * OVER_CAP from a movement's source envelope: `availableMinor` is what that
 * envelope holds, in the book's currency. The only OVER_CAP whose amount means
 * that, so the only one a transport sends as `availableMinor` (the others carry
 * an amount in another sense or currency, such as a forgive in the debt's).
 */
export class EnvelopeCapError extends EnvelopeError {
	constructor(message: string, heldMinor: Minor) {
		super("OVER_CAP", message, heldMinor);
		this.name = "EnvelopeCapError";
	}
}
