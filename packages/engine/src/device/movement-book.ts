import {
	BUDGET_REASON_OF,
	type BudgetReason,
} from "@retrospend/api-contract/errors";
import {
	EnvelopeCapError,
	EnvelopeError,
	type EnvelopeErrorCode,
} from "@retrospend/domain/envelope/errors";
import { toMinor } from "@retrospend/domain/envelope/units";
import { recordWrite, type WriteFn } from "../local-db";
import {
	MovementBodyError,
	type MovementMoment,
	MovementOnlineError,
	type MovementOnlineReason,
} from "../movement-kit";
import {
	MOVEMENT_ASSIGN_MUTATION,
	MOVEMENT_COVER_MUTATION,
	MOVEMENT_MOVE_MUTATION,
} from "../movement-mutations";
import {
	type AssignBody,
	assignEnvelope,
	type CoverBody,
	coverEnvelope,
	type MoveBody,
	type MovementResult,
	moveMoney,
} from "../movement-write-local";
import type { Store, Tx } from "../port";
import { type BookedWrite, bookedChangesOf } from "./book";
import {
	aheadOf,
	type MovementGateWhy,
	movementGate,
	waitingOn,
} from "./movement-gate";
import { type PendingEntry, readOverlaid } from "./pending";

// A person's assign, move or cover, as the device books it: the engine's
// movement mutations over the same fields the v1 bodies take, so the device's
// rows and the server's meet by the body's client-made ids. Unlike the other
// writes the answer is typed (`MovementAnswer`): a movement goes to the
// device only when the gate says so (movement-gate.ts), and a refusal is the
// domain's own (code, reason and availableMinor as the wire sends them), shown
// in the sheet instead of written online.

export type MovementOp =
	| { kind: "assign"; body: AssignBody }
	| { kind: "move"; body: MoveBody }
	| { kind: "cover"; body: CoverBody };

/** The row id the write is about: the movement's id, or an assign's batch. */
export const movementTargetOf = (op: MovementOp): string =>
	op.kind === "assign" ? op.body.batchId : op.body.id;

/** What the engine answers a movement with. */
export type MovementAnswer =
	/** Booked as it will be sent: the rows the entry keeps, and the RC-5 answer the sheet shows (Left before and after of each envelope moved, To assign before and after). */
	| {
			readonly kind: "booked";
			readonly booked: BookedWrite;
			readonly result: MovementResult;
	  }
	/**
	 * Nothing to do: the write has nothing to write (a SET to the Assigned the
	 * envelope already has, or a retry of rows already stored). Never queue it:
	 * the server writes no row either, and an entry with no rows would make
	 * later movements wait on it. `result` shows the same Left before and after.
	 */
	| { readonly kind: "unchanged"; readonly result: MovementResult }
	/** The server's to do and nothing waits ahead of it: send it now. `why` is the first thing that kept it off the device. */
	| {
			readonly kind: "online";
			readonly why: MovementGateWhy | MovementOnlineReason;
	  }
	/** Unsent writes (or one the device could not book) wait ahead of it: it is not sent ahead of them and clears when they send. */
	| { readonly kind: "busy" }
	/** A parked write waits ahead of it: it clears on Discard or Try again in Sync issues. */
	| { readonly kind: "blocked" }
	/** The domain refuses it, with the same `reason` the wire sends (and `availableMinor` on a cap), or the v1 route's schema does (`invalid_body`). */
	| {
			readonly kind: "refused";
			readonly reason: BudgetReason | "invalid_body";
			/** The engine error code; null for a body the schema refuses. */
			readonly code: EnvelopeErrorCode | null;
			readonly message: string;
			readonly availableMinor?: number;
	  };

/** The mutation of a movement write: its id, its figures and its write over `who`. */
export function movementPlanOf(
	op: MovementOp,
	who: MovementMoment,
): {
	id: string;
	touches: readonly string[];
	write: WriteFn<MovementResult>;
} {
	if (op.kind === "assign")
		return {
			id: MOVEMENT_ASSIGN_MUTATION.id,
			touches: MOVEMENT_ASSIGN_MUTATION.touches,
			write: assignEnvelope({ ...op.body, ...who }),
		};
	if (op.kind === "move")
		return {
			id: MOVEMENT_MOVE_MUTATION.id,
			touches: MOVEMENT_MOVE_MUTATION.touches,
			write: moveMoney({ ...op.body, ...who }),
		};
	return {
		id: MOVEMENT_COVER_MUTATION.id,
		touches: MOVEMENT_COVER_MUTATION.touches,
		write: coverEnvelope({ ...op.body, ...who }),
	};
}

/**
 * Books `op` in `tx` (a transaction the caller throws away). A refusal throws
 * the domain's EnvelopeError or a MovementBodyError; a movement the server
 * must take throws MovementOnlineError.
 */
export async function bookMovementIn(
	tx: Tx,
	op: MovementOp,
	who: MovementMoment,
): Promise<{ booked: BookedWrite; result: MovementResult }> {
	const { id, write } = movementPlanOf(op, who);
	const { value, undo } = await recordWrite(tx, id, write);
	// A SET keeps the Assigned it was asked to reach: its delta is the server's call at send.
	const target =
		op.kind === "assign" && op.body.mode === "set"
			? toMinor(
					op.body.items[0]?.amount ?? "0",
					value.toAssign.before.currency,
				)
			: undefined;
	return {
		booked: {
			bookedAt: who.now.getTime(),
			changes: bookedChangesOf(undo).map((c) =>
				c.table === "budgetMovements" &&
				c.after.kind === "SET" &&
				target !== undefined
					? { ...c, target }
					: c,
			),
			changed: [],
			base: null,
		},
		result: value,
	};
}

/** A refusal a booking met, as the typed answer; null for anything that is a fault. */
function answerOf(error: unknown): MovementAnswer | null {
	if (error instanceof EnvelopeError)
		return {
			kind: "refused",
			reason: BUDGET_REASON_OF[error.code],
			code: error.code,
			message: error.message,
			// Only a movement's own cap carries what the source envelope holds, as on the wire.
			...(error instanceof EnvelopeCapError
				? { availableMinor: error.availableMinor }
				: {}),
		};
	if (error instanceof MovementBodyError)
		return {
			kind: "refused",
			reason: "invalid_body",
			code: null,
			message: error.message,
		};
	if (error instanceof MovementOnlineError)
		return { kind: "online", why: error.reason };
	return null;
}

/** What `answerMovement` needs of the engine. */
export interface MovementDeps extends MovementMoment {
	readonly store: Store;
	/** The phone's outbox and acked list. */
	readonly entries: readonly PendingEntry[];
	readonly settledPull: number;
	/** The engine holds a whole pull (its status is ready). */
	readonly engineReady: boolean;
	/** features.budgetMoves of the server. */
	readonly feature: boolean;
}

/**
 * The typed answer for `op`: booked, online, busy, blocked or refused.
 *
 * Writes that wait ahead of the movement decide first: a parked one makes it
 * blocked, one the device never booked makes it busy, and a gate that is shut
 * with any write ahead makes it busy (never online ahead of queued writes).
 * With nothing ahead, a shut gate is online. Otherwise the movement is booked
 * over the overlay, so queued expenses and movements count, and answers with
 * the rows and the RC-5 numbers or the domain's refusal.
 */
export async function answerMovement(
	deps: MovementDeps,
	op: MovementOp,
): Promise<MovementAnswer> {
	const ahead = aheadOf(deps.entries);
	const waiting = waitingOn(ahead);
	if (waiting === "blocked") return { kind: "blocked" };
	return readOverlaid(
		deps.store,
		deps.entries,
		deps.settledPull,
		async (tx) => {
			const gate = await movementGate(tx, deps, {
				feature: deps.feature,
				engineReady: deps.engineReady,
			});
			if (!gate.open)
				return ahead.length > 0
					? ({ kind: "busy" } as const)
					: ({ kind: "online", why: gate.why } as const);
			if (waiting === "busy") return { kind: "busy" } as const;
			try {
				const { booked, result } = await bookMovementIn(tx, op, deps);
				return booked.changes.length === 0
					? ({ kind: "unchanged", result } as const)
					: ({ kind: "booked", booked, result } as const);
			} catch (error) {
				const answer = answerOf(error);
				if (!answer) throw error;
				// A movement the server must take is not sent ahead of queued writes either.
				return answer.kind === "online" && ahead.length > 0
					? ({ kind: "busy" } as const)
					: answer;
			}
		},
		deps,
	);
}
