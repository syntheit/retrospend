import { ID_TAKEN_MESSAGE, IdTakenError } from "@retrospend/domain/id-taken";
import { InvalidInputError } from "../port";
import { TransferOnlineError } from "../transfer-kit";

// What the phone says when it refuses a person's account write or transfer, in
// the words a sheet keys its answer by. The sheets show one error for any
// refusal (the write is never sent online), and a taken id also gets a new id
// for the next press.

/** Why the device refuses a wealth write: its own rules (`refused`), or an id the store already holds. */
export type WealthRefusalReason = "refused" | "id_taken";

/**
 * The reason behind a booking refusal (`DeviceEngine.bookRefusal`), or null
 * for what the server decides: a missing row (a pull may be stale), and a
 * TransferOnlineError, which is an InvalidInputError that means "the server
 * handles this" (a budget the device cannot read, a move that crosses into the
 * budget) and must keep going online.
 *
 * A taken id reaches here two ways: IdTakenError, and the InvalidInputError a
 * row insert throws with the shared id-taken sentence (every account and
 * transfer row does).
 */
export function wealthRefusalReason(
	error: Error | null,
): WealthRefusalReason | null {
	if (error instanceof IdTakenError) return "id_taken";
	if (error instanceof TransferOnlineError) return null;
	if (error instanceof InvalidInputError)
		return error.message === ID_TAKEN_MESSAGE ? "id_taken" : "refused";
	return null;
}
