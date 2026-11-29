import { InvalidInputError } from "../port";
import { TransferOnlineError } from "../transfer-kit";

// What the phone says when it refuses a person's account write or transfer, in
// the words a sheet keys its answer by. The sheets show one error for any
// refusal and the write is never sent online.

/** Why the device refuses a wealth write: its own rules. */
export type WealthRefusalReason = "refused";

/**
 * The reason behind a booking refusal (`DeviceEngine.bookRefusal`), or null
 * for what the server decides:
 * - A taken id (IdTakenError, which every row insert throws) is never a
 *   refusal. The first try may have gone online and been created while its
 *   answer was lost, so the retry goes out under the same key and the server
 *   replays it; a new id would write the account or move twice.
 * - A missing row (NotFoundError) may be a stale pull.
 * - A TransferOnlineError is an InvalidInputError that means "the server
 *   handles this" (a budget the device cannot read, a move that crosses into
 *   the budget): it must keep going online.
 * - A missing rate is unbooked, never an error.
 */
export function wealthRefusalReason(
	error: Error | null,
): WealthRefusalReason | null {
	if (error instanceof TransferOnlineError) return null;
	return error instanceof InvalidInputError ? "refused" : null;
}
