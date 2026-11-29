import type { MovementOp } from "@retrospend/engine/device";
import { newClientId } from "@/data/ids";
import { PARKED_BUDGET_MONTH_CLOSED } from "@/features/entry/send";
import { withTimeout } from "@/features/recurring/deviceSettle";
import {
	type MovementDevice,
	type MovementResult,
	movementOpOf,
	queueMovementOnDevice,
} from "./deviceMovements";
import type { BudgetMonth } from "./source";

// Try again on a movement the server refused for its month (the month closed
// while it waited). It is never sent again as it was, and never moved to the
// current month unasked: the same movement is booked in the month the server
// calls current, shown, and queued only when the person says yes. The parked
// entry holds every later movement of the book and the engine answers
// `blocked` while it is ahead, so the booking leaves it out (the engine's
// `replacing`) and the two change places in one step (`queueMovementOnDevice`):
// a movement the device then refuses leaves the parked one where it was.

export interface MovementAsk {
	/** Left before and after, and To assign before and after, in the current month: what the person is asked about. */
	result: MovementResult;
	/** The current month as the server reads it (the envelopes' names). */
	data: BudgetMonth;
	/** Queues it in place of the parked one and sends it; true when it is queued or sent. */
	save: () => Promise<boolean>;
}

/** The same movement in `month` under ids of its own: a new write, not a retry of the refused one. */
function inMonth(op: MovementOp, month: number): MovementOp {
	if (op.kind === "assign")
		return {
			kind: "assign",
			body: {
				...op.body,
				batchId: newClientId(),
				month,
				items: op.body.items.map((item) => ({ ...item, id: newClientId() })),
			},
		};
	const id = newClientId();
	return op.kind === "move"
		? { kind: "move", body: { ...op.body, id, month } }
		: { kind: "cover", body: { ...op.body, id, month } };
}

/**
 * What Try again would do for the parked movement `clientId`, or null when it
 * cannot be shown: not a parked month-closed movement, the current month
 * cannot be read, or the device does not book it (nothing is sent unseen).
 */
export async function movementAsk(input: {
	device: MovementDevice;
	clientId: string;
}): Promise<MovementAsk | null> {
	const { device, clientId } = input;
	const entry = (await device.outbox.all()).find(
		(e) => e.clientId === clientId,
	);
	if (
		entry?.state !== "conflict" ||
		entry.lastError !== PARKED_BUDGET_MONTH_CLOSED
	)
		return null;
	const op = movementOpOf(entry);
	if (!op) return null;
	const kept = (entry.payload as { title?: unknown } | undefined)?.title;
	const title = typeof kept === "string" ? kept : undefined;
	const data = await withTimeout((options) =>
		device.api.budget.month({}, options),
	);
	if (!data) return null;
	// One body, so pressing twice is the same write.
	const next = inMonth(op, data.month.key);
	const answer = await device.writes.bookMovement(next, {
		budgetMoves: device.budgetMoves,
		replacing: clientId,
	});
	if (answer.kind !== "booked") return null;
	return {
		result: answer.result,
		data,
		save: async () => {
			const done = await queueMovementOnDevice(device, next, title, clientId);
			return done.settled === "synced" || done.settled === "queued";
		},
	};
}
