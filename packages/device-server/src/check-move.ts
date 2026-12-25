/**
 * Whether a budget movement the phone keeps after a restore may go in now. It
 * goes in as a row, not through its route, so the check of the route's own
 * service is asked first, over the rows as they are. One row at a time, in the
 * order they were made, each written before the next is asked about.
 */
import {
	EnvelopeCapError,
	EnvelopeError,
	type EnvelopeErrorCode,
} from "@retrospend/domain/envelope/errors";
import { toMinor } from "@retrospend/domain/envelope/units";
import * as z from "zod";
import { userTransaction } from "~/server/db-tx";
import { budgetCurrencyIn } from "~/server/services/api-v1/budget/amounts";
import {
	checkMove,
	isMadeAgain,
	isStoredKind,
} from "~/server/services/envelope/movement.service";
import { db } from "./stubs/db";
import type { MoveRefusal, Outcome } from "./types";

const movementSchema = z.object({
	month: z.number(),
	fromEnvelopeId: z.string().nullable(),
	toEnvelopeId: z.string().nullable(),
	amount: z.string(),
	batchId: z.string().nullable(),
	// A kind nobody sorted is not kept.
	kind: z.string().refine(isStoredKind),
});

/** What each refusal of the envelope services is called here; null for one no move ends in. */
const REFUSED: Record<EnvelopeErrorCode, MoveRefusal | null> = {
	// Of a carried overspend; what an envelope holds is an EnvelopeCapError.
	OVER_CAP: "not_overspent",
	MONTH_CLOSED: "month_closed",
	NOT_FOUND: "not_found",
	INVALID: "invalid",
	NO_BOOK: "no_book",
	BOOK_EXISTS: null,
	ID_REUSED: null,
	ALREADY_UNDONE: null,
	DRAFT_OPEN: null,
	BOOK_IN_USE: null,
	ENVELOPE_CHANGED: null,
	UNDO_NEWER_FIRST: null,
};

export async function checkKeptMove(
	userId: string,
	row: unknown,
): Promise<Outcome> {
	const { amount, fromEnvelopeId, toEnvelopeId, month, kind, batchId } =
		movementSchema.parse(row);
	try {
		await userTransaction(db, userId, async (tx) =>
			checkMove(
				tx,
				userId,
				{
					kind,
					month,
					batchId,
					from: fromEnvelopeId,
					to: toEnvelopeId,
					minor: toMinor(amount, await budgetCurrencyIn(tx, userId)),
				},
				new Date(),
			),
		);
		return { ok: true, value: {} };
	} catch (error) {
		const code =
			error instanceof EnvelopeCapError
				? "not_enough_left"
				: error instanceof EnvelopeError
					? REFUSED[error.code]
					: null;
		if (!code) throw error;
		// device-sync leaves out a row the app makes by itself, and keeps the rest.
		const mark = isMadeAgain(kind, error) && { data: { madeAgain: true } };
		return { ok: false, error: { code, status: 409, ...mark } };
	}
}
