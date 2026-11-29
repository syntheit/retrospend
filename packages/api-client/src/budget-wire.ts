import {
	BUDGET_REASONS,
	type BudgetReason,
	type Problem,
} from "@retrospend/api-contract/errors";
import { payloadWithout } from "./entry-payload";
import type { RetrospendClient } from "./index";

// What a refused budget write says (contract 1.19.0): the stable `reason` on
// the problem body (its `code` stays bad_request, not_found or conflict) and,
// for a cap, what the source envelope holds. A queued write is parked on the
// reason, never on the sentence. Here, next to the client, so the phone's
// sender and the server's tests read the same fields.

/** A refused budget write: the stable reason, and `availableMinor` on budget_over_cap only. */
export type BudgetRefusal =
	| { reason: Exclude<BudgetReason, "budget_over_cap"> }
	| { reason: "budget_over_cap"; availableMinor?: number };

const REASONS: readonly unknown[] = BUDGET_REASONS;

/**
 * The budget refusal an error from the client carries, or null when it is not
 * one (a network failure, another problem, a server before 1.19.0 that sends
 * `code` alone). `availableMinor` is read only as an integer of a cap refusal.
 */
export function budgetRefusalOf(error: unknown): BudgetRefusal | null {
	// Read by shape, not by class: the error is the client's ORPCError, whose
	// `data` is the problem body, and the phone's sender must not load the
	// client's ES modules (its tests could not run) just to read a reason.
	if (typeof error !== "object" || error === null) return null;
	const data = (error as { data?: Partial<Problem> | null }).data;
	if (!REASONS.includes(data?.reason)) return null;
	const reason = data?.reason as BudgetReason;
	if (reason !== "budget_over_cap") return { reason } as BudgetRefusal;
	const available = data?.availableMinor;
	return Number.isInteger(available)
		? { reason, availableMinor: available }
		: { reason };
}

// The wire of the queued budget movements: an assign, move or cover under the
// client id the device booked it under (the batch id of an assign, the id of a
// move or cover), and the undo of a movement the server already holds. A
// movement has no version to check: the ledger is append-only and a retry
// under the same ids replays what was stored.

/** The outbox entity of every budget movement. */
export const BUDGET_ENTITY = "budget";
/** The entry kinds: one per route. None is a create, so no row of another entity can read as one. */
export const BUDGET_KINDS = ["assign", "move", "cover"] as const;
export type BudgetKind = (typeof BUDGET_KINDS)[number];

/** What an outbox entry for these writes holds (the phone's `OutboxEntry` has more). */
export interface BudgetEntry {
	/** The batch id of an assign, the movement id of a move or cover: also the Idempotency-Key. */
	clientId: string;
	entity: string;
	kind: string;
	payload: unknown;
}

/** What the call takes beyond the body: the idempotency key and the abort signal. */
export interface BudgetCallOptions {
	context: { idempotencyKey: string };
	signal: AbortSignal;
}

/** The undo token ("" when the server answered none). A movement has no version. */
export interface BudgetAnswer {
	undo: string;
}

type Body<T> = T extends (input: infer I, ...rest: never[]) => unknown
	? I
	: never;
type AssignBody = Body<RetrospendClient["budget"]["assign"]>;
type MoveBody = Body<RetrospendClient["budget"]["move"]>;
type CoverBody = Body<RetrospendClient["budget"]["cover"]>;

const NO_UNDO = "";

/** Whether `entry` is one `dispatchBudget` sends. */
export const isBudgetEntry = (entry: Pick<BudgetEntry, "entity">): boolean =>
	entry.entity === BUDGET_ENTITY;

/** The `targetId` of every movement entry of a book: they send in order, and a parked one holds the later ones. */
export const budgetTargetId = (bookId: string): string => `budget:${bookId}`;

/** The client id of the entry that books `op`: an assign's batch id, a move's or cover's own id. The one owner; the engine's `movementTargetOf` is held equal by a test. */
export const budgetClientIdOf = (
	op:
		| { kind: "assign"; body: { batchId: string } }
		| { kind: "move" | "cover"; body: { id: string } },
): string => (op.kind === "assign" ? op.body.batchId : op.body.id);

/** What a movement entry keeps for the phone and never sends: the envelope's name, the book's currency, and the parked entry a rebooked one replaces. */
export const BUDGET_PAYLOAD_LABELS = ["title", "currency", "replaces"] as const;

/**
 * The body the entry sends: its payload without what the Sync issues row and
 * the queue keep (`BUDGET_PAYLOAD_LABELS`), or null when the payload is not
 * one the route takes: not an object, or an assign that is not one item. A
 * batch is never sent from the phone, so a retry can never extend one (a retry
 * that adds an item to a stored batch id would write nothing for it).
 */
export function budgetBodyOf(
	entry: Pick<BudgetEntry, "kind" | "payload">,
): Record<string, unknown> | null {
	const payload = entry.payload;
	if (typeof payload !== "object" || payload === null || Array.isArray(payload))
		return null;
	const body = payloadWithout(payload, BUDGET_PAYLOAD_LABELS);
	if (entry.kind === "assign") {
		const items = body.items;
		if (!Array.isArray(items) || items.length !== 1) return null;
	}
	return body;
}

/** What the undo of a sent movement names: a move or cover by its id, an assign by its batch. */
export type BudgetTarget = { movementId: string } | { batchId: string };

export const budgetTargetOf = (
	entry: Pick<BudgetEntry, "kind" | "clientId">,
): BudgetTarget =>
	entry.kind === "assign"
		? { batchId: entry.clientId }
		: { movementId: entry.clientId };

/**
 * An assign, move or cover, written under the entry's client id whatever its
 * payload says (a re-based entry has a new one). A body the route does not
 * take throws before any request.
 */
export async function dispatchBudget(
	api: RetrospendClient,
	entry: BudgetEntry,
	options: BudgetCallOptions,
): Promise<BudgetAnswer> {
	const body = budgetBodyOf(entry);
	if (!body) throw new Error(`A budget ${entry.kind} needs a body it can send`);
	const id = entry.clientId;
	switch (entry.kind) {
		case "assign": {
			const done = await api.budget.assign(
				{ ...(body as AssignBody), batchId: id },
				options,
			);
			return { undo: done.undo ?? NO_UNDO };
		}
		case "move": {
			const done = await api.budget.move(
				{ ...(body as MoveBody), id },
				options,
			);
			return { undo: done.undo ?? NO_UNDO };
		}
		case "cover": {
			const done = await api.budget.cover(
				{ ...(body as CoverBody), id },
				options,
			);
			return { undo: done.undo ?? NO_UNDO };
		}
		default:
			throw new Error(`no ${entry.kind} of budget`);
	}
}

/**
 * The `id` of an undo, made from its idempotency key alone: a retry under the
 * same key sends the same body (a true replay, never `idempotency_key_reused`),
 * and another key (the next undo generation) is another id. A 128-bit
 * non-cryptographic hash in the shape of a version 4 uuid, which is all the
 * route asks of it.
 */
export function undoIdOf(key: string): string {
	// cyrb128: four 32-bit words from the text.
	let h1 = 1779033703;
	let h2 = 3144134277;
	let h3 = 1013904242;
	let h4 = 2773480762;
	for (let i = 0; i < key.length; i++) {
		const k = key.charCodeAt(i);
		h1 = h2 ^ Math.imul(h1 ^ k, 597399067);
		h2 = h3 ^ Math.imul(h2 ^ k, 2869860233);
		h3 = h4 ^ Math.imul(h3 ^ k, 951274213);
		h4 = h1 ^ Math.imul(h4 ^ k, 2716044179);
	}
	h1 = Math.imul(h3 ^ (h1 >>> 18), 597399067);
	h2 = Math.imul(h4 ^ (h2 >>> 22), 2869860233);
	h3 = Math.imul(h1 ^ (h3 >>> 17), 951274213);
	h4 = Math.imul(h2 ^ (h4 >>> 19), 2716044179);
	const hex = [h1, h2, h3, h4]
		.map((w) => (w >>> 0).toString(16).padStart(8, "0"))
		.join("");
	const variant = ((Number.parseInt(hex[16] as string, 16) & 3) | 8).toString(
		16,
	);
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * The undo of a movement the server holds, by its id: the in-memory token the
 * answer gave is lost on a restart, and this route needs none. `id` is the
 * batch id of the mirror rows (`undoIdOf` the undo's key: a retry under the
 * same id is a no-op). Another undo of the same movement (a lost answer, or
 * another device) is answered `budget_already_undone`, and the money is back
 * either way, so that is a done undo, not a failure.
 */
export async function undoBudgetMovement(
	api: RetrospendClient,
	input: { id: string; target: BudgetTarget },
	options: BudgetCallOptions,
): Promise<void> {
	try {
		await api.budget.undoMovement(input, options);
	} catch (error) {
		if (budgetRefusalOf(error)?.reason !== "budget_already_undone") throw error;
	}
}
