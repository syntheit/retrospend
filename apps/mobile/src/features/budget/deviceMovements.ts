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

/** The parked entries a rebooked movement takes the place of: the one it replaces, and every one being replaced together (all left out of the booking). */
interface Replacing {
	old: string;
	all: readonly string[];
}

/** Whether `entry` is a budget entry the server refused for its closed month. */
export const isMonthClosedMovement = (
	entry: Pick<OutboxEntry, "entity" | "state" | "lastError">,
): boolean =>
	isBudgetEntry(entry) &&
	entry.state === "conflict" &&
	entry.lastError === PARKED_BUDGET_MONTH_CLOSED;

/**
 * Books `op` over the outbox and queues it, inside the caller's exclusive
 * section. Answers what was booked (`send`) or why nothing was queued.
 */
async function bookAndQueue(
	device: MovementDevice,
	op: MovementOp,
	title: string | undefined,
	replacing: Replacing | undefined,
): Promise<MovementSettled | { send: MovementResult }> {
	const { outbox, writes } = device;
	// Only entries still parked for their month are left out of the booking: one
	// that turned into another refusal (a cap) or left must keep counting and blocking.
	let left: string[] | undefined;
	if (replacing !== undefined) {
		const open = await outbox.all();
		left = replacing.all.filter((id) =>
			open.some((e) => e.clientId === id && isMonthClosedMovement(e)),
		);
		if (!left.includes(replacing.old)) return { settled: "blocked" };
	}
	const answer = await writes.bookMovement(op, {
		budgetMoves: device.budgetMoves,
		...(left !== undefined ? { replacing: left } : {}),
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
			await device.outbox.enqueue({
				clientId: budgetClientIdOf(op),
				entity: BUDGET_ENTITY,
				kind: op.kind,
				targetId: budgetTargetId(bookId),
				baseVersion: null,
				payload: {
					...op.body,
					...(title === undefined ? {} : { title }),
					currency: answer.result.toAssign.before.currency,
					// A stop before the old entry leaves is finished by `finishReplacements`.
					...(replacing === undefined ? {} : { replaces: replacing.old }),
				},
				device: deviceOf(answer.booked),
			});
			if (replacing !== undefined) await outbox.discard(replacing.old);
			await writes.refresh().catch(() => undefined);
			return { send: answer.result };
		}
	}
}

/** Where an entry queued by `bookAndQueue` ended up after one flush. */
async function settledAfterFlush(
	device: MovementDevice,
	clientId: string,
	result: MovementResult,
): Promise<MovementSettled> {
	const { outbox } = device;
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
 * Books `op`, queues it and sends it once. `title` (the envelope's name) and
 * the book's currency are kept for the Sync issues row and never sent. Never
 * queued: a batch (an assign of more than one item, which the device does not
 * book and a retry could extend), a write with no rows (`unchanged`), and
 * anything the engine answers online, busy, blocked or refused.
 */
export async function queueMovementOnDevice(
	device: MovementDevice,
	op: MovementOp,
	title?: string,
): Promise<MovementSettled> {
	if (op.kind === "assign" && op.body.items.length !== 1)
		return { settled: "online" };
	const queued = await exclusive(device.outbox, () =>
		bookAndQueue(device, op, title, undefined),
	);
	if (!("send" in queued)) return queued;
	return settledAfterFlush(device, budgetClientIdOf(op), queued.send);
}

/** One movement refused for its closed month, booked again: `old` is its parked entry. */
export interface Rebooking {
	op: MovementOp;
	title?: string;
	old: string;
}

/**
 * Takes the place of entries parked for a closed month: each `op` is booked as
 * if every parked entry named here were not there (one of them would answer
 * blocked, and two would lock each other), in queue order, all in one
 * exclusive section. Each new entry is in the outbox before its old one
 * leaves, so a stop in between leaves both, never neither. An entry that is no
 * longer parked for its month answers `blocked`, and the run stops at the
 * first movement not queued (what was replaced stays replaced). One flush
 * sends them in order. Answers one settled per movement handled.
 */
export async function replaceMovementsOnDevice(
	device: MovementDevice,
	items: readonly Rebooking[],
): Promise<MovementSettled[]> {
	const all = items.map((i) => i.old);
	const handled = await exclusive(device.outbox, async () => {
		const out: (
			| MovementSettled
			| { send: MovementResult; clientId: string }
		)[] = [];
		for (const item of items) {
			const answer =
				item.op.kind === "assign" && item.op.body.items.length !== 1
					? ({ settled: "online" } as const)
					: await bookAndQueue(device, item.op, item.title, {
							old: item.old,
							all,
						});
			if ("send" in answer) {
				out.push({ send: answer.send, clientId: budgetClientIdOf(item.op) });
				continue;
			}
			out.push(answer);
			break;
		}
		return out;
	});
	const settled: MovementSettled[] = [];
	for (const h of handled)
		settled.push(
			"send" in h ? await settledAfterFlush(device, h.clientId, h.send) : h,
		);
	return settled;
}

/**
 * Finishes a rebooking a stop cut short: a parked month-closed entry that a
 * queued or sent entry already replaces (its `replaces`) is discarded, not
 * booked again. Answers how many it discarded.
 */
export async function finishReplacements(
	device: MovementDevice,
): Promise<number> {
	const { outbox } = device;
	return exclusive(outbox, async () => {
		const open = await outbox.all();
		const replaced = new Set(
			[...open, ...(await outbox.acked())].flatMap((e) => {
				const by = (e.payload as { replaces?: unknown } | undefined)?.replaces;
				return isBudgetEntry(e) && typeof by === "string" ? [by] : [];
			}),
		);
		let count = 0;
		for (const e of open)
			if (isMonthClosedMovement(e) && replaced.has(e.clientId)) {
				await outbox.discard(e.clientId);
				count++;
			}
		if (count > 0) await device.writes.refresh().catch(() => undefined);
		return count;
	});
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
