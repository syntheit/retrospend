import { envelopeLaneOf } from "../envelope-edit-local";
import type { MovementMoment } from "../movement-kit";
import type { Store } from "../port";
import { discardMovement, discardUnchecked } from "./movement-discard";
import type { PendingEntry } from "./pending";

// Undo on the device is a discard of an envelope edit this device booked and
// has not sent (Revision 2 item 5 of slice-device-envelope-edits.md). Two
// kinds of later write can depend on it, and either refuses the discard:
//  - a later unsent edit of the same envelope: it chains on this one and was
//    booked over the row this one left, so discarding only the first would
//    leave the second on a version that never existed (refuse, never both);
//  - for a target, a later queued movement: a target can change how a month
//    closes, and next month's take back cap runs on the projected close, so
//    the later movements are run again without it (movement-discard.ts).
// A rename or a regroup moves no figure, so nothing but its own lane depends
// on it. Every undo of a sent edit is the server's (undoChange, with the
// version the device last read).

export type EnvelopeDiscard =
	/** Nothing queued behind it depends on it: the entry may be discarded. */
	| { readonly kind: "ok" }
	/** These later queued entries depend on it: discard them first, or keep it. */
	| { readonly kind: "dependent"; readonly entries: readonly string[] }
	/** The server has it: its undo is the server's (v1 undo with the change id and the version read). */
	| { readonly kind: "sent" }
	/** No such entry. */
	| { readonly kind: "unknown" };

/** The later unsent edits of the target's envelope, oldest first. */
function chainedOn(
	entries: readonly PendingEntry[],
	target: PendingEntry,
): PendingEntry[] {
	const envelopeId = envelopeLaneOf(target.targetId);
	if (envelopeId === null) return [];
	return entries
		.slice(entries.indexOf(target) + 1)
		.filter(
			(e) => e.ack === undefined && envelopeLaneOf(e.targetId) === envelopeId,
		);
}

/**
 * Whether `clientId`, an unsent envelope edit, may be discarded now. Over the
 * overlay of `entries`, in a transaction that is thrown away. Fails closed:
 * with later queued entries the device cannot check (not a whole copy, a read
 * that failed), the discard is refused, naming them.
 */
export async function discardEnvelopeEdit(
	store: Store,
	entries: readonly PendingEntry[],
	settledPull: number,
	clientId: string,
	who: MovementMoment,
	/** The engine cannot run the check: answer from the entries alone. */
	checked = true,
): Promise<EnvelopeDiscard> {
	const target = entries.find((e) => e.clientId === clientId);
	if (!target) return { kind: "unknown" };
	if (target.ack !== undefined) return { kind: "sent" };
	const chained = chainedOn(entries, target);
	if (chained.length > 0)
		return { kind: "dependent", entries: chained.map((e) => e.clientId) };
	const moved = checked
		? await discardMovement(store, entries, settledPull, clientId, who)
		: discardUnchecked(entries, settledPull, clientId);
	return moved.kind === "dependent" || moved.kind === "ok"
		? moved
		: { kind: "ok" };
}
