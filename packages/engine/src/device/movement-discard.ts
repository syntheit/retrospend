import { EnvelopeError } from "@retrospend/domain/envelope/errors";
import {
	type NewMovement,
	Tracker,
} from "@retrospend/domain/envelope/movement";
import { toMinor } from "@retrospend/domain/envelope/units";
import { BudgetUnreadable } from "../budget-book";
import { storedRowOf } from "../movement-kit";
import {
	type DeviceMovementState,
	deviceMovementState,
} from "../movement-snapshot";
import type { Store, TableRows, Tx } from "../port";
import { countsInOverlay, type PendingEntry, replayEntry } from "./pending";

// Undo on the device is a discard of a movement entry this device booked and
// has not sent (Revision 2 item 3 of slice-device-envelopes.md). The money it
// moved may be what a later queued movement draws on, so the discard is
// refused while one depends on it: the later entries are run again without
// it, in order, over the rest of the overlay, with each cap checked as the
// domain checks it and each stacked SET kept at the target it was booked to
// reach (its delta is recomputed, as the server recomputes it at send).
// Every undo of a sent or a server-made movement is the server's.

type Row = TableRows["budgetMovements"];

export type MovementDiscard =
	/** Nothing queued behind it depends on it: the entry may be discarded. */
	| { readonly kind: "ok" }
	/** These later queued movements would be refused without it: discard them first, or keep it. */
	| { readonly kind: "dependent"; readonly entries: readonly string[] }
	/** The server has it: its undo is the server's (v1 undo with the movement or batch id). */
	| { readonly kind: "sent" }
	/** No such entry. */
	| { readonly kind: "unknown" };

const rowsOf = (entry: PendingEntry): Row[] =>
	entry.changes.flatMap((c) => (c.table === "budgetMovements" ? [c.after] : []));

const asMovement = (row: Row, minor: number): NewMovement => ({
	id: row.id,
	month: row.month,
	from: row.fromEnvelopeId,
	to: row.toEnvelopeId,
	minor,
	kind: row.kind as NewMovement["kind"],
	batchId: row.batchId,
	...(row.revertsId === null ? {} : { revertsId: row.revertsId }),
});

/** The envelope a row names and the signed amount it moves into it. */
const signedInto = (row: Row, minor: number) =>
	row.toEnvelopeId !== null
		? { envelopeId: row.toEnvelopeId, delta: minor }
		: { envelopeId: row.fromEnvelopeId as string, delta: -minor };

/** Whether the cap applies to this row: out of an envelope, and not a SET this month (B5: it never blocks). */
const isCapped = (row: NewMovement, current: number) =>
	row.from !== null && !(row.kind === "SET" && row.month <= current);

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
	// An entry with no movement rows booked nothing that anything can depend on.
	if (rowsOf(target).length === 0)
		return { kind: "answered", answer: { kind: "ok" } };
	const later = new Set(
		entries
			.slice(entries.indexOf(target) + 1)
			.filter(
				(e) =>
					e.ack === undefined &&
					countsInOverlay(e, settledPull) &&
					rowsOf(e).length > 0,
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
 * The entries of the overlay in order over `tx`, with `visit` called for each
 * later movement entry instead of its plain replay. Entries before the one
 * discarded replay as the overlay replays them.
 */
async function pass(
	tx: Tx,
	entries: readonly PendingEntry[],
	settledPull: number,
	skip: PendingEntry | null,
	later: ReadonlySet<PendingEntry>,
	visit: (entry: PendingEntry) => Promise<void>,
) {
	for (const entry of entries) {
		if (entry === skip || !countsInOverlay(entry, settledPull)) continue;
		if (later.has(entry)) await visit(entry);
		else replayEntry(tx, entry);
	}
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
	who: { readonly userId: string; readonly now: Date },
): Promise<MovementDiscard> {
	const found = laterOf(entries, settledPull, clientId);
	if (found.kind !== "later") return found.answer;
	const { target, later } = found;
	const stateOf = (tx: Tx): Promise<DeviceMovementState | null> =>
		deviceMovementState(tx, who.userId, who.now);

	// With it: where each later SET was booked to land (Assigned after it), in the order it ran.
	const targets = new Map<string, number>();
	const dependents = new Set<string>();
	const rolledBack = async (
		run: (tx: Tx) => Promise<void>,
	): Promise<void> => {
		try {
			await store.transaction(async (tx) => {
				await run(tx);
				throw new Discard();
			});
		} catch (error) {
			if (!(error instanceof Discard)) throw error;
		}
	};
	try {
		await rolledBack((tx) =>
			pass(tx, entries, settledPull, null, later, async (entry) => {
				for (const row of rowsOf(entry)) {
					const state = await stateOf(tx);
					if (state && row.kind === "SET") {
						const { envelopeId, delta } = signedInto(
							row,
							toMinor(String(row.amount), state.snapshot.currency),
						);
						targets.set(
							row.id,
							state.snapshot.assigned(envelopeId, row.month) + delta,
						);
					}
					tx.put("budgetMovements", row);
				}
			}),
		);
		// Without it: the later entries run again against what is left.
		await rolledBack((tx) =>
			pass(tx, entries, settledPull, target, later, async (entry) => {
				for (const row of rowsOf(entry)) {
					const state = await stateOf(tx);
					if (!state) {
						dependents.add(entry.clientId);
						continue;
					}
					const { currency, current } = state.snapshot;
					const minor = toMinor(String(row.amount), currency);
					let next = asMovement(row, minor);
					if (row.kind === "SET") {
						const { envelopeId } = signedInto(row, minor);
						const delta =
							(targets.get(row.id) ?? 0) -
							state.snapshot.assigned(envelopeId, row.month);
						// A SET that has nothing left to do writes no row.
						if (delta === 0) continue;
						next = {
							...next,
							from: delta < 0 ? envelopeId : null,
							to: delta < 0 ? null : envelopeId,
							minor: Math.abs(delta),
						};
					}
					if (isCapped(next, current))
						try {
							new Tracker(state.snapshot).check(next);
						} catch (error) {
							if (!(error instanceof EnvelopeError)) throw error;
							dependents.add(entry.clientId);
						}
					tx.put("budgetMovements", storedRowOf(next, state.bookId, currency));
				}
			}),
		);
	} catch (error) {
		// Fail closed: a budget the device cannot read cannot say nothing depends on it.
		if (!(error instanceof BudgetUnreadable)) throw error;
		return discardUnchecked(entries, settledPull, clientId);
	}
	return dependents.size === 0
		? { kind: "ok" }
		: { kind: "dependent", entries: [...dependents] };
}

/** Thrown after a pass ran, so its transaction rolls back instead of committing. */
class Discard extends Error {}
