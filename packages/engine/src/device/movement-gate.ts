import { addMonths } from "@retrospend/domain/envelope/calendar";
import { BudgetUnreadable } from "../budget-book";
import { budgetStatus } from "../budget-gate";
import { sealedClosesOf } from "../close-sealed";
import { ENVELOPE_UPDATE_ENTITY } from "../envelope-edit-local";
import { pinSealed } from "../frozen-sealed";
import type { MovementMoment } from "../movement-kit";
import {
	type DeviceMovementState,
	deviceMovementState,
} from "../movement-snapshot";
import type { Reader } from "../port";
import type { PendingEntry } from "./pending";

// When a budget movement may be booked on the device (M7, slice-device-
// envelopes.md Revision 3 item 2 and Revision 2 items 5 and 6). The device
// books only when it can see the book exactly as the server will on send, and
// otherwise leaves the movement to the server, which answers by its own clock.
// One rule per condition, one owner: this file. The engine reads it for the
// answer (movement-book.ts) and nothing else decides it.

/** The first condition that keeps a movement off the device. */
export type MovementGateWhy =
	/** The server does not say it takes device movements (features.budgetMoves). */
	| "feature_off"
	/** The engine does not hold a whole pull: idle, pulling or failed. After a phone schema upgrade the budget snapshot is kept while the movements are being pulled again, so the snapshot alone reads ready. */
	| "engine_not_ready"
	/** The budget cannot be read in full: no book (or not all of it yet), a stale block, a sync reset. */
	| "budget_not_ready"
	/** A value the app does not know, or a block it does not hold. */
	| "budget_unreadable"
	/** Limits books fund through plan rows the device may never hold (planFundFrom is not synced). */
	| "limits"
	/** A paused book writes nothing on the device (the server has no such check; this is a device choice). */
	| "paused"
	/** The previous month's close is not on the device yet: the month turned and the server has not closed the one before. */
	| "month_not_closed";

export type MovementGate =
	| { readonly open: true; readonly state: DeviceMovementState }
	| { readonly open: false; readonly why: MovementGateWhy };

const shut = (why: MovementGateWhy): MovementGate => ({ open: false, why });

/**
 * Whether the device can see the book at all: the feature flag, a whole engine
 * and a readable budget. The part of the gate every budget write on the device
 * needs (a rename needs no more); `movementGate` adds what moves a figure.
 */
export async function bookGate(
	db: Reader,
	who: MovementMoment,
	on: { readonly feature: boolean; readonly engineReady: boolean },
): Promise<MovementGate> {
	if (!on.feature) return shut("feature_off");
	if (!on.engineReady) return shut("engine_not_ready");
	if (budgetStatus(db) !== "ready") return shut("budget_not_ready");
	let state: DeviceMovementState | null;
	try {
		state = await deviceMovementState(db, who.userId, who.now, who.sealed);
	} catch (error) {
		if (error instanceof BudgetUnreadable) return shut("budget_unreadable");
		throw error;
	}
	if (!state) return shut("budget_not_ready");
	return { open: true, state };
}

/**
 * Whether the device may book a movement, or a target (which moves the same
 * figures through the close), over `db` (an overlay or the store) at `now`.
 * Every condition must hold, each alone keeps it online: the book gate, not
 * Limits, not paused, and the previous month closed on the device (unless the
 * book began this month). The month window is the clock on both sides: the
 * book's zone and month start decide the current month, here and on the server.
 */
export async function movementGate(
	db: Reader,
	who: MovementMoment,
	on: { readonly feature: boolean; readonly engineReady: boolean },
): Promise<MovementGate> {
	// One read of the sealed set: the book is loaded over it and the previous
	// month's close is asked of the same one, so a pull between the two cannot
	// split them.
	const sealed = pinSealed(who.sealed);
	const gate = await bookGate(db, { ...who, sealed }, on);
	if (!gate.open) return gate;
	const { state } = gate;
	if (state.style === "LIMITS") return shut("limits");
	if (state.paused) return shut("paused");
	const { current } = state.snapshot;
	if (state.startMonth < current) {
		const previous = addMonths(current, -1);
		const sealedCloses = sealed?.()?.monthCloses;
		// Absent: unprotected, the table. Otherwise the sealed set's, and a set
		// that has not loaded (null) holds none: not closed, never the table.
		const closed =
			sealedCloses === undefined
				? db
						.list("monthCloses")
						.some((c) => c.bookId === state.bookId && c.month === previous)
				: sealedClosesOf(sealedCloses ?? undefined, state.bookId).some(
						(c) => c.month === previous,
					);
		if (!closed) return shut("month_not_closed");
	}
	return gate;
}

/**
 * The entity names of writes that never move Left or To assign: an account's
 * own balance and legs, and an envelope's rename or regroup (a target is not
 * here: it can change how a month closes). Every other entry, and any name this list does not
 * know, counts as moving the budget (fail closed): expenses, a transfer's fee
 * expense, a recurring post, a category's kind, and the movements themselves.
 */
export const LEAVES_BUDGET_ALONE: ReadonlySet<string> = new Set([
	"accounts",
	ENVELOPE_UPDATE_ENTITY,
]);

/**
 * The entries a movement would be queued behind: not yet accepted by the
 * server (open or parked) and moving the budget. Oldest first.
 */
export function aheadOf(entries: readonly PendingEntry[]): PendingEntry[] {
	return entries.filter(
		(e) => e.ack === undefined && !LEAVES_BUDGET_ALONE.has(e.entity),
	);
}

/**
 * What a movement does while writes wait ahead of it, whatever the gate says.
 * A parked entry makes it blocked: the person must discard or retry it
 * (Sync issues). An entry the device never booked (no rate, a refused
 * booking: no rows) is missing from the overlay, so the book the movement
 * would read is wrong: busy until it sends. Null when every entry ahead is
 * booked and counted: the movement queues behind them.
 */
export function waitingOn(
	ahead: readonly PendingEntry[],
): "blocked" | "busy" | null {
	if (ahead.some((e) => e.parked)) return "blocked";
	if (ahead.some((e) => e.changes.length === 0)) return "busy";
	return null;
}
