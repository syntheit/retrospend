import {
	BUDGET_REASON_OF,
	type BudgetReason,
} from "@retrospend/api-contract/errors";
import {
	EnvelopeError,
	type EnvelopeErrorCode,
} from "@retrospend/domain/envelope/errors";
import { deviceMonthView } from "../budget-figures";
import {
	ENVELOPE_TARGET_ENTITY,
	ENVELOPE_UPDATE_ENTITY,
	EnvelopeOnlineError,
	type EnvelopeOnlineReason,
	EnvelopeVersionUnknownError,
	envelopeLaneOf,
	type SetTargetAnswerRows,
	type SetTargetBody,
	setEnvelopeTarget,
	type UpdateAnswerRows,
	type UpdateEnvelopeBody,
	updateEnvelope,
} from "../envelope-edit-local";
import {
	ENVELOPE_SET_TARGET_MUTATION,
	ENVELOPE_UPDATE_MUTATION,
} from "../envelope-mutations";
import { recordWrite, type WriteFn } from "../local-db";
import {
	MovementBodyError,
	type MovementMoment,
	MovementOnlineError,
	type MovementOnlineReason,
} from "../movement-kit";
import type { Store, Tx } from "../port";
import { type BookedWrite, bookedChangesOf } from "./book";
import { type EnvelopeEditView, viewOfEdit } from "./envelope-edit-view";
import { bookGate, type MovementGateWhy, movementGate } from "./movement-gate";
import { type PendingChange, type PendingEntry, readOverlaid } from "./pending";

// A person's set-target, rename or regroup, as the device books it: the
// engine's envelope mutations over the same fields the v1 bodies take, so the
// device's row and the server's meet by the envelope's id. Like a movement,
// the answer is typed (`EnvelopeAnswer`): an edit goes to the device only when
// the gate says so (movement-gate.ts: a target is gated exactly as a movement,
// a rename or a regroup only by a readable book), and a refusal is the
// domain's own (code and reason as the wire sends them), shown in the sheet
// instead of written online.
//
// What an edit waits for is its own lane and what it follows, never the whole
// queue:
//  - an unsent edit of the same envelope: this one chains on it (the outbox's
//    envelope lane; `envelopeBase.after`), and the version it sends is the one
//    that edit's answer names, never the placeholder the overlay shows;
//  - the unsent entries that made or changed the recurring expense or the debt
//    a bill follows (`chainOn`): the server must have them first.
// A parked entry in either holds this edit (`blocked`) until it is discarded
// or sent.

export type EnvelopeOp =
	| { kind: "setTarget"; body: SetTargetBody }
	| { kind: "updateEnvelope"; body: UpdateEnvelopeBody };

/** The client id of the entry that books `op`: the edit's own id, which names it for its undo. */
export const envelopeClientIdOf = (op: EnvelopeOp): string => op.body.id;

/** The entity of the entry that books `op`. A rename or a regroup moves no figure, so its entity is in LEAVES_BUDGET_ALONE; a target is not (a movement waits behind it). */
export const envelopeEntityOf = (op: EnvelopeOp): string =>
	op.kind === "setTarget" ? ENVELOPE_TARGET_ENTITY : ENVELOPE_UPDATE_ENTITY;

/** What the engine answers an envelope edit with. */
export type EnvelopeAnswer =
	/** Booked as it will be sent: the rows the entry keeps, what it is based on, and the answer the sheet shows. */
	| {
			readonly kind: "booked";
			readonly booked: BookedWrite;
			readonly result: SetTargetAnswerRows | UpdateAnswerRows;
			/** What the edit changes in the budget's own view: the envelope's target and need, what the bills still need. */
			readonly view: EnvelopeEditView;
	  }
	/** Nothing to do: the edit would write nothing (a regroup to the group it is in). Never queue it. */
	| {
			readonly kind: "unchanged";
			readonly result: SetTargetAnswerRows | UpdateAnswerRows;
	  }
	/** The server's to do and nothing waits ahead of it: send it now. `why` is the first thing that kept it off the device. */
	| {
			readonly kind: "online";
			readonly why:
				| MovementGateWhy
				| MovementOnlineReason
				| EnvelopeOnlineReason;
	  }
	/** Unsent writes of this envelope or of what it follows wait ahead of it: it is not sent ahead of them and clears when they send. */
	| { readonly kind: "busy" }
	/** A parked write of this envelope or of what it follows waits ahead of it: it clears on Discard or Try again in Sync issues. */
	| { readonly kind: "blocked" }
	/** The domain refuses it, with the same `reason` the wire sends, or the route's schema does (`invalid_body`), or the envelope has no version yet (`sync_first`). */
	| {
			readonly kind: "refused";
			readonly reason: BudgetReason | "invalid_body" | "sync_first";
			/** The engine error code; null for a body the schema refuses and for "Sync first". */
			readonly code: EnvelopeErrorCode | null;
			readonly message: string;
	  };

/** The mutation of an envelope edit: its id, its figures and its write over `who`. */
export function envelopePlanOf(
	op: EnvelopeOp,
	who: MovementMoment & { readonly usedIds?: ReadonlySet<string> },
): {
	id: string;
	touches: readonly string[];
	write: WriteFn<SetTargetAnswerRows | UpdateAnswerRows>;
} {
	if (op.kind === "setTarget")
		return {
			id: ENVELOPE_SET_TARGET_MUTATION.id,
			touches: ENVELOPE_SET_TARGET_MUTATION.touches,
			write: setEnvelopeTarget({ ...op.body, ...who }),
		};
	return {
		id: ENVELOPE_UPDATE_MUTATION.id,
		touches: ENVELOPE_UPDATE_MUTATION.touches,
		write: updateEnvelope({ ...op.body, ...who }),
	};
}

/** The entries an edit of `envelopeId` is queued behind: the unsent ones of its lane, oldest first. */
const laneOf = (entries: readonly PendingEntry[], envelopeId: string) =>
	entries.filter(
		(e) =>
			e.ack === undefined &&
			(envelopeLaneOf(e.targetId) === envelopeId ||
				e.changes.some((c) => c.table === "envelopes" && c.id === envelopeId)),
	);

/**
 * The unsent entries that made or changed what a bill target follows: the
 * recurring expense (any write of the template) or the debt (the account's
 * creation). Oldest first. A target that follows neither has none.
 */
export function followedBy(
	entries: readonly PendingEntry[],
	op: EnvelopeOp,
): PendingEntry[] {
	if (op.kind !== "setTarget" || op.body.target === null) return [];
	const target = op.body.target;
	if (target.kind === "BILL_TEMPLATE")
		return entries.filter(
			(e) =>
				e.ack === undefined &&
				(e.changes.some(
					(c) => c.table === "recurringTemplates" && c.id === target.templateId,
				) ||
					(e.entity === "recurring" && e.targetId === target.templateId)),
		);
	if (target.kind === "BILL_LIABILITY")
		return entries.filter(
			(e) =>
				e.ack === undefined &&
				(e.changes.some(
					(c) =>
						c.table === "accounts" &&
						c.id === target.liabilityId &&
						c.before === null,
				) ||
					(e.entity === "accounts" && e.targetId === target.liabilityId)),
		);
	return [];
}

/** Every unsent entry `op` waits for: its envelope's lane, then what its target follows. */
export const heldFor = (
	entries: readonly PendingEntry[],
	op: EnvelopeOp,
): PendingEntry[] => [
	...laneOf(entries, op.body.envelopeId),
	...followedBy(entries, op),
];

/**
 * Books `op` in `tx` (a transaction the caller throws away). A refusal throws
 * the domain's EnvelopeError, a MovementBodyError or EnvelopeVersionUnknownError;
 * an edit the server must take throws EnvelopeOnlineError.
 */
export async function bookEnvelopeIn(
	tx: Tx,
	op: EnvelopeOp,
	who: MovementMoment & { readonly usedIds?: ReadonlySet<string> },
): Promise<{
	booked: BookedWrite;
	result: SetTargetAnswerRows | UpdateAnswerRows;
	view: EnvelopeEditView;
}> {
	const { id, write } = envelopePlanOf(op, who);
	// The month as the rows are now, then as the write leaves them: the dry run's figures.
	const month = () =>
		deviceMonthView(tx, who.userId, () => who.now, who.sealed);
	const before = await month();
	const { value, undo } = await recordWrite(tx, id, write);
	const view = viewOfEdit(before, await month(), op.body.envelopeId);
	// Fail closed: a month the device cannot read cannot show what the edit changes, so the server takes it.
	if (!view) throw new MovementOnlineError("budget_unreadable");
	return {
		view,
		booked: {
			bookedAt: who.now.getTime(),
			changes: bookedChangesOf(undo),
			changed: namedFieldsOf(op),
			base: null,
		},
		result: value,
	};
}

/** The names of the fields an edit changes (a name sent is a rename), for the phone's re-base. */
function namedFieldsOf(op: EnvelopeOp): string[] {
	if (op.kind === "setTarget") return ["kind", "target"];
	return [
		...(op.body.name !== undefined ? ["name"] : []),
		...(op.body.groupId !== undefined ? ["groupId"] : []),
	];
}

/** A refusal a booking met, as the typed answer; null for anything that is a fault. */
function answerOf(error: unknown): EnvelopeAnswer | null {
	if (error instanceof EnvelopeError)
		return {
			kind: "refused",
			reason: BUDGET_REASON_OF[error.code],
			code: error.code,
			message: error.message,
		};
	if (error instanceof MovementBodyError)
		return {
			kind: "refused",
			reason: "invalid_body",
			code: null,
			message: error.message,
		};
	if (error instanceof EnvelopeVersionUnknownError)
		return {
			kind: "refused",
			reason: "sync_first",
			code: null,
			message: error.message,
		};
	if (error instanceof EnvelopeOnlineError)
		return { kind: "online", why: error.reason };
	if (error instanceof MovementOnlineError)
		return { kind: "online", why: error.reason };
	return null;
}

/** What `answerEnvelopeEdit` needs of the engine. */
export interface EnvelopeDeps extends MovementMoment {
	readonly store: Store;
	/** The phone's outbox and acked list. */
	readonly entries: readonly PendingEntry[];
	readonly settledPull: number;
	/** The engine holds a whole pull (its status is ready). */
	readonly engineReady: boolean;
	/** features.envelopeEdits of the server. */
	readonly feature: boolean;
}

/**
 * The typed answer for `op`: booked, unchanged, online, busy, blocked or
 * refused.
 *
 * A parked write of the envelope's lane or of what the target follows makes
 * it blocked. An unsent write there makes it busy when the device cannot
 * answer (never online ahead of queued writes). With nothing there, a shut
 * gate is online. Otherwise the edit is booked over the overlay, so queued
 * writes count, and answers with the rows and what it is based on, or the
 * domain's refusal.
 */
export async function answerEnvelopeEdit(
	deps: EnvelopeDeps,
	op: EnvelopeOp,
): Promise<EnvelopeAnswer> {
	const lane = laneOf(deps.entries, op.body.envelopeId);
	const followed = followedBy(deps.entries, op);
	const held = heldFor(deps.entries, op);
	if (held.some((e) => e.parked)) return { kind: "blocked" };
	const usedIds = new Set(deps.entries.map((e) => e.clientId));
	// An edit queued behind another of its envelope is checked against the
	// version that edit's answer will name, not the placeholder it leaves.
	const based = lane.length > 0 ? withoutVersion(op) : op;
	return readOverlaid(
		deps.store,
		deps.entries,
		deps.settledPull,
		async (tx) => {
			const gate = await (op.kind === "setTarget" ? movementGate : bookGate)(
				tx,
				deps,
				{ feature: deps.feature, engineReady: deps.engineReady },
			);
			if (!gate.open)
				return held.length > 0
					? ({ kind: "busy" } as const)
					: ({ kind: "online", why: gate.why } as const);
			try {
				const { booked, result, view } = await bookEnvelopeIn(tx, based, {
					now: deps.now,
					userId: deps.userId,
					sealed: deps.sealed,
					usedIds,
				});
				const envelopeBase = baseOf(booked.changes, lane, op.body.envelopeId);
				const withBase: BookedWrite = {
					...booked,
					...(envelopeBase ? { envelopeBase } : {}),
					...(followed.length > 0
						? { chainOn: followed.map((e) => e.clientId) }
						: {}),
				};
				return booked.changes.length === 0
					? ({ kind: "unchanged", result } as const)
					: ({ kind: "booked", booked: withBase, result, view } as const);
			} catch (error) {
				const answer = answerOf(error);
				if (!answer) throw error;
				// An edit the server must take is not sent ahead of queued writes it follows either.
				return answer.kind === "online" && held.length > 0
					? ({ kind: "busy" } as const)
					: answer;
			}
		},
		deps,
	);
}

/** `op` without the version its caller read: the lane ahead of it decides the base. */
function withoutVersion(op: EnvelopeOp): EnvelopeOp {
	const { expectedVersion: _read, ...body } = op.body;
	return op.kind === "setTarget"
		? { kind: "setTarget", body: body as SetTargetBody }
		: { kind: "updateEnvelope", body: body as UpdateEnvelopeBody };
}

/**
 * What the booked edit is based on. Behind an unsent edit of the envelope it
 * is that entry (the newest in the lane): its answer names the version this
 * one sends. Otherwise it is the version the row held before the write moved
 * it, which a pull or an ack named (the overlay lays an acked entry's version
 * over the row), never a placeholder: nothing unsent of this envelope is
 * ahead, so no earlier edit of it has moved the version locally.
 */
function baseOf(
	changes: readonly PendingChange[],
	lane: readonly PendingEntry[],
	envelopeId: string,
): { version: number } | { after: string } | null {
	const last = lane[lane.length - 1];
	if (last) return { after: last.clientId };
	const row = changes.find(
		(c) => c.table === "envelopes" && c.id === envelopeId,
	);
	return row?.table === "envelopes" ? { version: row.before.version } : null;
}
