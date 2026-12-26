import type { RetrospendClient } from "@retrospend/api-client";
import { isUnheard } from "@retrospend/domain/save-outcome";
import { failureOf, isStale } from "@/lib/failure";
import { type PendingWrite, sentBody } from "./draft";
import { SEND_TIMEOUT_MS, type UndoRef } from "./send";

// Saving an edit of a saved expense. An edit is sent at once and never
// queued: it replaces a row the server holds, so it needs the server's answer
// (the dry run already showed what changes) and its undo token.

export type EditOutcome =
	/** The server took it; the token puts the old values back. */
	| { status: "saved"; undo: UndoRef }
	/** Nobody can tell: it may be saved, so the expense is read again. */
	| { status: "unsure" }
	/** The session ended; nothing was stored, and it can be sent again after signing in. */
	| { status: "offline" }
	/** The server read it and said no (a split, or money that moved in an account). */
	| { status: "refused" }
	/** The expense is a newer one than the edit was made on. Nothing was written. */
	| { status: "changed" }
	/** Another change took too long; nothing was stored, and it can be sent again. */
	| { status: "busy" };

/**
 * `idempotencyKey` belongs to this exact body: a retry of the same edit (after
 * no answer) replays the first write instead of writing twice.
 */
export async function saveExpenseEdit(
	api: RetrospendClient,
	write: PendingWrite,
	idempotencyKey: string,
): Promise<EditOutcome> {
	const timeout = new AbortController();
	const timer = setTimeout(() => timeout.abort(), SEND_TIMEOUT_MS);
	const body = sentBody(write);
	try {
		const options = {
			context: { idempotencyKey },
			signal: timeout.signal,
		};
		if (write.entity === "shared-expenses") {
			const result = await api["shared-expenses"].update(
				body as Parameters<(typeof api)["shared-expenses"]["update"]>[0],
				options,
			);
			return {
				status: "saved",
				undo: { entity: "shared-expenses", token: result.undo },
			};
		}
		const result = await api.expenses.update(
			body as Parameters<typeof api.expenses.update>[0],
			options,
		);
		return {
			status: "saved",
			undo: { entity: "expenses", token: result.undo },
		};
	} catch (error) {
		if (isUnheard(error)) return { status: "unsure" };
		if ((error as { status?: number }).status === 401)
			return { status: "offline" };
		if (isStale(error)) return { status: "changed" };
		return { status: failureOf(error) === "busy" ? "busy" : "refused" };
	} finally {
		clearTimeout(timer);
	}
}
