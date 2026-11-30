import { EnvelopeError } from "@retrospend/domain/envelope/errors";
import { BudgetUnreadable } from "../budget-book";
import { ENVELOPE_TARGET_ENTITY } from "../envelope-edit-local";
import { type MovementMoment, storedRowOf } from "../movement-kit";
import { deviceMovementState } from "../movement-snapshot";
import type { Store } from "../port";
import { rebookedRows } from "./movement-replay";
import {
	countsInOverlay,
	type MovementChange,
	type PendingEntry,
	replayEntry,
} from "./pending";

// Undo on the device is a discard of a movement entry this device booked and
// has not sent (Revision 2 item 3 of slice-device-envelopes.md). The money it
// moved may be what a later queued movement draws on, so the discard is
// refused while one depends on it: the later entries are run again without
// it, in order, over the rest of the overlay, with each cap checked as the
// domain checks it (movement-replay.ts runs them through assignRows and
// moveRow) and each queued SET run again to the target it was asked to reach
// (its delta is recomputed, as the server recomputes it at send).
// Every undo of a sent or a server-made movement is the server's.

export type MovementDiscard =
	/** Nothing queued behind it depends on it: the entry may be discarded. */
	| { readonly kind: "ok" }
	/** These later queued movements would be refused without it: discard them first, or keep it. */
	| { readonly kind: "dependent"; readonly entries: readonly string[] }
	/** The server has it: its undo is the server's (v1 undo with the movement or batch id). */
	| { readonly kind: "sent" }
	/** No such entry. */
	| { readonly kind: "unknown" };

const changesOf = (entry: PendingEntry): MovementChange[] =>
	entry.changes.filter(
		(c): c is MovementChange => c.table === "budgetMovements",
	);

/** What can be said of a discard from the entries alone: its answer, or the target and the later queued movements that might depend on it. */
function laterOf(
	entries: readonly PendingEntry[],
	settledPull: number,
	clientId: string,
):
	| { kind: "answered"; answer: MovementDiscard }
	| { kind: "later"; target: PendingEntry; later: Set<PendingEntry> } {
	const target = entries.find((e) => e.clientId === clientId);
	if (!target) return { kind: "answered", answer: { kind: "unknown" } };
	if (target.ack !== undefined)
		return { kind: "answered", answer: { kind: "sent" } };
	// An entry with no movement rows booked nothing that anything can depend on,
	// except a target: it can change how a month closes, and so the cap of a later
	// queued movement (next month's take back runs on the projected close).
	if (
		changesOf(target).length === 0 &&
		target.entity !== ENVELOPE_TARGET_ENTITY
	)
		return { kind: "answered", answer: { kind: "ok" } };
	const later = new Set(
		entries
			.slice(entries.indexOf(target) + 1)
			.filter(
				(e) =>
					e.ack === undefined &&
					countsInOverlay(e, settledPull) &&
					changesOf(e).length > 0,
			),
	);
	return later.size === 0
		? { kind: "answered", answer: { kind: "ok" } }
		: { kind: "later", target, later };
}

/**
 * The answer when the device cannot run the check (not a whole copy, a read
 * that failed): fail closed, so with later queued movements the discard is
 * refused, naming them.
 */
export function discardUnchecked(
	entries: readonly PendingEntry[],
	settledPull: number,
	clientId: string,
): MovementDiscard {
	const found = laterOf(entries, settledPull, clientId);
	return found.kind === "answered"
		? found.answer
		: { kind: "dependent", entries: [...found.later].map((e) => e.clientId) };
}

/**
 * Whether `clientId`, an unsent movement entry, may be discarded now. Over
 * the overlay of `entries`, in a transaction that is thrown away.
 */
export async function discardMovement(
	store: Store,
	entries: readonly PendingEntry[],
	settledPull: number,
	clientId: string,
	who: MovementMoment,
): Promise<MovementDiscard> {
	const found = laterOf(entries, settledPull, clientId);
	if (found.kind !== "later") return found.answer;
	const { target, later } = found;
	const dependents = new Set<string>();
	try {
		// Without it: the later entries run again against what is left, each row
		// through the domain's rules (rebookedRows), its cap included.
		await store.transaction(async (tx) => {
			for (const entry of entries) {
				if (entry === target || !countsInOverlay(entry, settledPull)) continue;
				if (!later.has(entry)) {
					await replayEntry(tx, entry, who);
					continue;
				}
				for (const change of changesOf(entry)) {
					const state = await deviceMovementState(
						tx,
						who.userId,
						who.now,
						who.sealed,
					);
					if (!state) {
						dependents.add(entry.clientId);
						continue;
					}
					try {
						for (const row of rebookedRows(change.after, change.target, state))
							tx.put(
								"budgetMovements",
								storedRowOf(row, state.bookId, state.snapshot.currency),
							);
					} catch (error) {
						if (!(error instanceof EnvelopeError)) throw error;
						dependents.add(entry.clientId);
						// The row stays as booked, so what follows is judged on it.
						tx.put("budgetMovements", change.after);
					}
				}
			}
			throw new Discard();
		});
	} catch (error) {
		if (error instanceof BudgetUnreadable)
			// Fail closed: a budget the device cannot read cannot say nothing depends on it.
			return discardUnchecked(entries, settledPull, clientId);
		if (!(error instanceof Discard)) throw error;
	}
	return dependents.size === 0
		? { kind: "ok" }
		: { kind: "dependent", entries: [...dependents] };
}

/** Thrown after a pass ran, so its transaction rolls back instead of committing. */
class Discard extends Error {}
