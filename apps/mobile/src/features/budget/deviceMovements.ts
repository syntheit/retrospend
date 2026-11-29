import type { RetrospendClient } from "@retrospend/api-client";
import {
	BUDGET_ENTITY,
	BUDGET_KINDS,
	budgetBodyOf,
	budgetClientIdOf,
	budgetTargetId,
	isBudgetEntry,
} from "@retrospend/api-client/budget-wire";
import type { MovementAnswer, MovementOp } from "@retrospend/engine/device";
import type { DeviceWrites } from "@/data/device-engine";
import type { Outbox, OutboxEntry } from "@/data/outbox";
import { transportFor } from "@/data/transport";
import {
	deviceOf,
	exclusive,
	flushThenOutcome,
	type UndoResult,
	undoSaved,
} from "@/features/entry/queue";
import {
	PARKED_BUDGET_MONTH_CLOSED,
	type UndoRef,
} from "@/features/entry/send";

// A person's assign, move or cover under the dev flag, when the server says it
// takes them (features.budgetMoves): the device books it over the writes still
// waiting and answers typed (the engine's `bookMovement`), the entry carries
// the client id it booked under (an assign's batch id, a move's or cover's
// own id) and one flush sends it. Offline it waits on the phone. Every
// movement of a book shares one `targetId`, so they send in order and a parked
// one holds the later ones; an earlier write that moves the budget goes first
// (`waitsForBudgetWrites`). The device never shows its own budget figure: the
// answer's `result` is the one the sheet shows, and only inside the sheet.

/** What a movement needs of the engine, the outbox and the server. */
export interface MovementDevice {
	api: RetrospendClient;
	outbox: Outbox;
	writes: DeviceWrites;
	/** `budgetMovesOn`: whether the server takes these writes. */
	budgetMoves: boolean;
}

type Refused = Extract<MovementAnswer, { kind: "refused" }>;

/** The RC-5 answer: each moved envelope's Left before and after, and To assign before and after. */
export type MovementResult = Extract<
	MovementAnswer,
	{ kind: "booked" }
>["result"];

/**
 * Where a movement ended up. Nothing is queued for the last five. `parked`
 * names the server's reason (`budget_over_cap` carries what the envelope held).
 */
export type MovementSettled =
	/** The server has it. Undo takes the movement back by its id (`undoMovementOnDevice`). */
	| {
			settled: "synced";
			clientId: string;
			undo: UndoRef | null;
			result: MovementResult;
	  }
	/** Waiting on this phone for a connection, or for the writes ahead of it. */
	| { settled: "queued"; clientId: string; result: MovementResult }
	/** The server refused it: it stays under Couldn't sync. */
	| {
			settled: "parked";
			clientId: string;
			reason: string;
			availableMinor?: number;
			result: MovementResult;
	  }
	/** Not booked on the device: write it online. */
	| { settled: "online" }
	/** Writes the device could not book wait ahead of it: it clears when they send. */
	| { settled: "busy" }
	/** A parked write waits ahead of it: Couldn't sync resolves it first. */
	| { settled: "blocked" }
	/** The device refused it, as the server would: said in the sheet, never written online. */
	| ({ settled: "refused" } & Pick<
			Refused,
			"reason" | "code" | "message" | "availableMinor"
	  >)
	/** It has nothing to write (a SET to what the envelope holds): nothing is queued. */
	| { settled: "unchanged"; result: MovementResult };

/** The book the booked rows belong to, or null when it booked none (then there is nothing to queue). */
function bookOf(
	changes: Extract<MovementAnswer, { kind: "booked" }>["booked"]["changes"],
): string | null {
	for (const c of changes)
		if (c.table === "budgetMovements") return c.after.bookId;
	return null;
}

/**
 * Books `op`, queues it and sends it once. `title` (the envelope's name) and
 * the book's currency are kept for the Sync issues row and never sent. Never
 * queued: a batch (an assign of more than one item, which the device does not
 * book and a retry could extend), a write with no rows (`unchanged`), and
 * anything the engine answers online, busy, blocked or refused.
 *
 * `replacing` is a parked entry (refused for its closed month) this one takes
 * the place of: it is booked as if that entry were not there, and the two
 * change places in one step, after the new one is in the outbox (a stop in
 * between leaves both, never neither). An entry that is no longer parked for
 * its month answers `blocked` and nothing is queued.
 */
export async function queueMovementOnDevice(
	device: MovementDevice,
	op: MovementOp,
	title?: string,
	replacing?: string,
): Promise<MovementSettled> {
	if (op.kind === "assign" && op.body.items.length !== 1)
		return { settled: "online" };
	const { outbox, writes } = device;
	const clientId = budgetClientIdOf(op);
	const queued = await exclusive(
		outbox,
		async (): Promise<MovementSettled | { send: MovementResult }> => {
			if (replacing !== undefined) {
				const old = (await outbox.all()).find((e) => e.clientId === replacing);
				if (
					!old ||
					!isBudgetEntry(old) ||
					old.state !== "conflict" ||
					old.lastError !== PARKED_BUDGET_MONTH_CLOSED
				)
					return { settled: "blocked" };
			}
			const answer = await writes.bookMovement(op, {
				budgetMoves: device.budgetMoves,
				...(replacing !== undefined ? { replacing } : {}),
			});
			switch (answer.kind) {
				case "online":
					return { settled: "online" };
				case "busy":
				case "blocked":
					return { settled: answer.kind };
				case "refused":
					return {
						settled: "refused",
						reason: answer.reason,
						code: answer.code,
						message: answer.message,
						...(answer.availableMinor !== undefined
							? { availableMinor: answer.availableMinor }
							: {}),
					};
				case "unchanged":
					return { settled: "unchanged", result: answer.result };
				case "booked": {
					const bookId = bookOf(answer.booked.changes);
					if (bookId === null)
						return { settled: "unchanged", result: answer.result };
					await outbox.enqueue({
						clientId,
						entity: BUDGET_ENTITY,
						kind: op.kind,
						targetId: budgetTargetId(bookId),
						baseVersion: null,
						payload: {
							...op.body,
							...(title === undefined ? {} : { title }),
							currency: answer.result.toAssign.before.currency,
						},
						device: deviceOf(answer.booked),
					});
					if (replacing !== undefined) await outbox.discard(replacing);
					await writes.refresh().catch(() => undefined);
					return { send: answer.result };
				}
			}
		},
	);
	if (!("send" in queued)) return queued;
	const { send: result } = queued;
	const sent = await flushThenOutcome({
		outbox,
		api: device.api,
		transport: transportFor(device.api),
		clientId,
	});
	if (sent.status === "synced")
		return { settled: "synced", clientId, undo: sent.undo, result };
	if (sent.status === "queued") return { settled: "queued", clientId, result };
	const held = (await outbox.all()).find((e) => e.clientId === clientId);
	return {
		settled: "parked",
		clientId,
		reason: sent.reason,
		...(held?.availableMinor !== undefined
			? { availableMinor: held.availableMinor }
			: {}),
		result,
	};
}

/**
 * Takes a movement back. Never sent: removed from the outbox, refused (`failed`,
 * no request) while a later queued movement would be refused without it (the
 * engine's `discardMovement`, which reruns their caps; the order of movements
 * is not the outbox's `isLastForTarget`, since they share a `targetId`). Sent:
 * the server's undo by the movement's or batch's id, with an id of its own for
 * every undo.
 */
export function undoMovementOnDevice(input: {
	device: MovementDevice;
	clientId: string;
}): Promise<UndoResult> {
	const { device, clientId } = input;
	return undoSaved({
		outbox: device.outbox,
		api: device.api,
		transport: transportFor(device.api),
		clientId,
		refuse: async () =>
			(await device.writes.discardMovement(clientId)).kind === "dependent",
	});
}

/**
 * The op a parked movement was queued as, to show again (a movement refused
 * for its month is previewed in the current month and asked about, never sent
 * as it was), or null when its payload does not read.
 */
export function movementOpOf(
	entry: Pick<OutboxEntry, "entity" | "kind" | "payload" | "clientId">,
): MovementOp | null {
	if (!isBudgetEntry(entry)) return null;
	const kind = BUDGET_KINDS.find((k) => k === entry.kind);
	const body = budgetBodyOf(entry);
	return kind && body ? ({ kind, body } as MovementOp) : null;
}
