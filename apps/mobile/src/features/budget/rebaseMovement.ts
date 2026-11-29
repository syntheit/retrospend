import type { MovementOp } from "@retrospend/engine/device";
import { newClientId } from "@/data/ids";
import { withTimeout } from "@/features/recurring/deviceSettle";
import {
	finishReplacements,
	isMonthClosedMovement,
	type MovementDevice,
	type MovementResult,
	movementOpOf,
	type Rebooking,
	replaceMovementsOnDevice,
} from "./deviceMovements";
import type { BudgetMonth } from "./source";

// Try again on movements the server refused for their month (the month closed
// while they waited). They are never sent again as they were, and never moved
// to the current month unasked: the same movements are booked in the month the
// server calls current, shown, and queued only when the person says yes, all
// of them at once after one ask. They are all rebooked together because each
// parked entry holds every later movement of the book (one shared target) and
// the engine answers `blocked` while one is ahead: rebooking one alone would
// find its sibling in the way, and queue behind it. The booking leaves the
// whole set out (the engine's `replacing`), and each new entry takes the place
// of its old one (`replaceMovementsOnDevice`): a movement the device then
// refuses leaves the rest where they were.

export interface MovementAsk {
	/** The first movement's Left before and after, and To assign before and after, in the current month: what the person is asked about. */
	result: MovementResult;
	/** The current month as the server reads it (the envelopes' names). */
	data: BudgetMonth;
	/** How many movements Try again books again. */
	count: number;
	/** Queues them in place of the parked ones and sends them; true when every one is queued or sent. */
	save: () => Promise<boolean>;
}

/** Nothing to ask: a stop had already queued the replacements, and the old entries are now gone. */
export interface MovementFinished {
	finished: true;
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
 * What Try again would do for the parked month-closed movements, or null when
 * it cannot be shown: none is parked for its month, one does not read, the
 * current month cannot be read, or the device does not book the first
 * (nothing is sent unseen). Only the first is booked to show: the rest book
 * over it, one by one, when the person says yes. A stop that had already
 * queued the replacements of some is finished first (`finishReplacements`).
 */
export async function movementAsk(input: {
	device: MovementDevice;
}): Promise<MovementAsk | MovementFinished | null> {
	const { device } = input;
	const finished = await finishReplacements(device);
	const parked = (await device.outbox.all())
		.filter(isMonthClosedMovement)
		.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
	if (parked.length === 0) return finished > 0 ? { finished: true } : null;
	const data = await withTimeout((options) =>
		device.api.budget.month({}, options),
	);
	if (!data) return null;
	// One body each, so pressing twice is the same writes.
	const items: Rebooking[] = [];
	for (const entry of parked) {
		const op = movementOpOf(entry);
		if (!op) return null;
		const kept = (entry.payload as { title?: unknown } | undefined)?.title;
		items.push({
			op: inMonth(op, data.month.key),
			...(typeof kept === "string" ? { title: kept } : {}),
			old: entry.clientId,
		});
	}
	const first = items[0] as Rebooking;
	const answer = await device.writes.bookMovement(first.op, {
		budgetMoves: device.budgetMoves,
		replacing: items.map((i) => i.old),
	});
	if (answer.kind !== "booked") return null;
	return {
		result: answer.result,
		data,
		count: items.length,
		save: async () => {
			const done = await replaceMovementsOnDevice(device, items);
			return (
				done.length === items.length &&
				done.every((d) => d.settled === "synced" || d.settled === "queued")
			);
		},
	};
}
