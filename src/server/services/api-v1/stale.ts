import { EnvelopeError } from "@retrospend/domain/envelope/errors";
import { TRPCError } from "@trpc/server";
import {
	STALE_UNDO,
	StaleUndoError,
} from "~/server/services/envelope/refusal-map";

/**
 * What the envelope engine says when an undo no longer applies: it was
 * already taken back, a newer edit sits on top of it, or the state it needs
 * is gone ("there is no style change to undo"), or the budget a set-up made
 * has been used since. A token's input is signed by
 * the server, so a refusal like this is the state having moved on: 409.
 * Missing rows stay 404 and a closed month or a cap stays 400 (the engine's
 * own validation), so a real error is never hidden. Which codes count as stale
 * is STALE_UNDO in services/envelope/refusal-map.ts.
 */
export async function staleAsConflict<T>(run: () => Promise<T>): Promise<T> {
	try {
		return await run();
	} catch (error) {
		if (error instanceof EnvelopeError && STALE_UNDO.has(error.code))
			throw new TRPCError({
				code: "CONFLICT",
				message: error.message,
				cause: new StaleUndoError(error),
			});
		throw error;
	}
}
