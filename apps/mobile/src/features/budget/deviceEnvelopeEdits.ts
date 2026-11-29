import type { RetrospendClient } from "@retrospend/api-client";
import { budgetRefusalOf } from "@retrospend/api-client/budget-wire";
import {
	ENVELOPE_TARGET_ENTITY,
	ENVELOPE_UPDATE_ENTITY,
	isEnvelopeEntry,
} from "@retrospend/api-client/envelope-wire";
import {
	envelopeLane,
	envelopeLaneOf,
} from "@retrospend/domain/envelope/envelope-lane";
import type {
	BookedWrite,
	EnvelopeAnswer,
	EnvelopeOp,
} from "@retrospend/engine/device";
import type { DeviceWrites } from "@/data/device-engine";
import type { BaseVersion, Outbox } from "@/data/outbox";
import { transportFor } from "@/data/transport";
import {
	deviceOf,
	exclusive,
	flushThenOutcome,
	type UndoResult,
	undoSaved,
} from "@/features/entry/queue";
import {
	knownEnvelopeVersion,
	PARKED_UNDO_NEWER_FIRST,
	type Transport,
	type UndoRef,
	undoFor,
} from "@/features/entry/send";

// A person's set-target, rename or regroup of an envelope under the dev flag,
// when the server says it takes them (features.envelopeEdits): the device
// books it over the writes still waiting and answers typed (the engine's
// `bookEnvelopeEdit`), the entry carries the change id it booked under and the
// version it was based on, and one flush sends it. Offline it waits on the
// phone. Every edit of one envelope shares a lane (`envelope:<id>`), so a
// second edit chains on the first's ack and a parked one holds the later ones;
// a rename or regroup leaves the budget alone, a target holds the movements
// behind it (outbox-chain.ts). The device never shows its own figure: the
// answer's `result` is the one the sheet shows, and only inside the sheet.

/** What an envelope edit needs of the engine, the outbox and the server. */
export interface EnvelopeEditDevice {
	api: RetrospendClient;
	outbox: Outbox;
	writes: DeviceWrites;
	/** `envelopeEditsOn`: whether the server takes these edits. */
	envelopeEdits: boolean;
}

type Booked = Extract<EnvelopeAnswer, { kind: "booked" }>;
type Refused = Extract<EnvelopeAnswer, { kind: "refused" }>;

/** The engine's answer of an edit: the rows' figures the sheet shows. */
export type EnvelopeEditResult = Booked["result"];

/**
 * Where an edit ended up. Nothing is queued for the last five. `parked` names
 * the server's reason.
 */
export type EnvelopeEditSettled =
	/** The server has it. Undo takes it back by its change id (`undoEnvelopeEditOnDevice`). */
	| {
			settled: "synced";
			clientId: string;
			undo: UndoRef | null;
			result: EnvelopeEditResult;
	  }
	/** Waiting on this phone for a connection, or for the writes ahead of it. */
	| { settled: "queued"; clientId: string; result: EnvelopeEditResult }
	/** The server refused it: it stays under Couldn't sync. */
	| {
			settled: "parked";
			clientId: string;
			reason: string;
			result: EnvelopeEditResult;
	  }
	/** Not booked on the device: write it online. */
	| { settled: "online" }
	/** Writes the device could not book wait ahead of it: it clears when they send. */
	| { settled: "busy" }
	/** A parked write of this envelope or of what it follows waits ahead of it: Couldn't sync resolves it first. */
	| { settled: "blocked" }
	/** The device refused it, as the server would: said in the sheet, never written online. */
	| ({ settled: "refused" } & Pick<Refused, "reason" | "code" | "message">)
	/** It has nothing to write (a regroup to the group it is in): nothing is queued. */
	| { settled: "unchanged"; result: EnvelopeEditResult };

/** The entity an edit is queued under: a target waits movements behind it, a rename or regroup does not. */
export const envelopeEntityOf = (op: EnvelopeOp): string =>
	op.kind === "setTarget" ? ENVELOPE_TARGET_ENTITY : ENVELOPE_UPDATE_ENTITY;

/** The version an entry is based on, as the outbox keeps it: the version read (text), or the earlier edit it chains on. */
export function baseOfBooked(booked: BookedWrite): BaseVersion | null {
	const base = booked.envelopeBase;
	if (!base) return null;
	return "after" in base ? { after: base.after } : String(base.version);
}

/**
 * What an entry keeps of an edit's body: the envelope, the fields it sends and
 * the name for the Sync issues row. The version is never kept (the base
 * decides it at send), and neither is the change id (the entry's own).
 */
export function payloadOfEdit(
	body: object,
	title: string | undefined,
): Record<string, unknown> {
	const { expectedVersion: _read, ...kept } = body as Record<string, unknown>;
	return title === undefined ? kept : { ...kept, title };
}

/** Where an entry queued by `queueEnvelopeEditOnDevice` ended up after one flush. */
async function settledAfterFlush(
	device: EnvelopeEditDevice,
	clientId: string,
	result: EnvelopeEditResult,
): Promise<EnvelopeEditSettled> {
	const sent = await flushThenOutcome({
		outbox: device.outbox,
		api: device.api,
		transport: transportFor(device.api),
		clientId,
	});
	if (sent.status === "synced")
		return { settled: "synced", clientId, undo: sent.undo, result };
	if (sent.status === "queued") return { settled: "queued", clientId, result };
	return { settled: "parked", clientId, reason: sent.reason, result };
}

/**
 * Books `op`, queues it on its envelope's lane and sends it once. `title` (the
 * envelope's name) is kept for the Sync issues row and never sent. Never
 * queued: an edit with no rows (`unchanged`), a category change (the server's),
 * and anything the engine answers online, busy, blocked or refused.
 */
export async function queueEnvelopeEditOnDevice(
	device: EnvelopeEditDevice,
	op: EnvelopeOp,
	title?: string,
): Promise<EnvelopeEditSettled> {
	const { outbox, writes } = device;
	const queued = await exclusive(
		outbox,
		async (): Promise<EnvelopeEditSettled | { send: EnvelopeEditResult }> => {
			const answer = await writes.bookEnvelopeEdit(op, {
				envelopeEdits: device.envelopeEdits,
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
					};
				case "unchanged":
					return { settled: "unchanged", result: answer.result };
				case "booked": {
					// Fail closed: the engine books nothing with the switch off, and nothing is queued on its word if it did.
					if (!device.envelopeEdits) return { settled: "online" };
					const baseVersion = baseOfBooked(answer.booked);
					// Nothing says which version it rests on: never sent unchecked.
					if (baseVersion === null) return { settled: "online" };
					await outbox.enqueue({
						clientId: op.body.id,
						entity: envelopeEntityOf(op),
						kind: "update",
						targetId: envelopeLane(op.body.envelopeId),
						baseVersion,
						payload: payloadOfEdit(op.body, title),
						...(answer.booked.chainOn?.length
							? { chainOn: answer.booked.chainOn }
							: {}),
						device: deviceOf(answer.booked),
					});
					await writes.refresh().catch(() => undefined);
					return { send: answer.result };
				}
			}
		},
	);
	if (!("send" in queued)) return queued;
	return settledAfterFlush(device, op.body.id, queued.send);
}

/**
 * Whether an edit of any of `envelopeIds` is still on the phone: `blocked`
 * when one is parked (Couldn't sync resolves it first), `busy` when one waits
 * to send, null when none does. For a write the server alone can take (a
 * combine), which must never go ahead of an edit of an envelope it names: read
 * from the outbox as it is now, by the lane each edit queues under.
 */
export async function envelopeEditsAhead(
	outbox: Outbox,
	envelopeIds: readonly string[],
): Promise<{ kind: "busy" | "blocked"; envelopeId: string } | null> {
	const { open } = await outbox.snapshot();
	const ahead = open.flatMap((e) => {
		const id = isEnvelopeEntry(e) ? envelopeLaneOf(e.targetId) : null;
		return id !== null && envelopeIds.includes(id)
			? [{ id, parked: e.state === "conflict" }]
			: [];
	});
	const parked = ahead.find((e) => e.parked);
	const first = parked ?? ahead[0];
	return first
		? { kind: parked ? "blocked" : "busy", envelopeId: first.id }
		: null;
}

/** What `undoEnvelopeEditOnDevice` answers: the undo of the newer edit comes first, or the usual. */
export type EnvelopeUndoResult = UndoResult | "newer_first";

/**
 * The latest version of the envelope the device knows: the newest of what the
 * server named this run (an edit's or an undo's answer) and the pulled row with
 * the phone's own acked edits laid over it. Never the undone edit's own
 * answered version: undoing a newer edit moves it again.
 */
async function latestVersion(
	writes: DeviceWrites,
	envelopeId: string,
): Promise<number | null> {
	const seen = await writes.overlayEnvelope(envelopeId).catch(() => null);
	const known = knownEnvelopeVersion(envelopeId);
	const versions = [seen?.version, known].filter(
		(v): v is number => typeof v === "number",
	);
	return versions.length > 0 ? Math.max(...versions) : null;
}

/**
 * Takes an envelope edit back.
 * - Never sent: removed from the outbox, refused (`failed`, no request) while
 *   a later queued edit of the same envelope chains on it (`newer_first`) and,
 *   for a target, while a later queued movement would be refused without it
 *   (the engine's `discardEnvelopeEdit`).
 * - Sent: the server's undo by the change id, with the latest version the
 *   device knows of the envelope and a key of its own for every undo. Refused
 *   locally (`newer_first`, no request) while a later edit of the same envelope
 *   is queued, or sent and not undone: only what the outbox knows is read, the
 *   server's own refusal (`budget_undo_newer_first`) answers the same.
 * An entry that left the lists (a pull retired it) is judged by the lane the
 * sender noted: any entry still on it refuses. Fail closed.
 */
export function undoEnvelopeEditOnDevice(input: {
	device: EnvelopeEditDevice;
	clientId: string;
}): Promise<EnvelopeUndoResult> {
	const { device, clientId } = input;
	const { outbox, writes, api } = device;
	let newerFirst = false;
	const base = transportFor(api);
	// The version is read when the undo runs, inside the queue, never from the ref the sender kept at send.
	const transport: Transport = {
		dispatch: base.dispatch,
		undo: async (ref, key) => {
			const edit = ref.envelope;
			if (!edit)
				throw new Error("An undo of an envelope edit needs its change");
			const expectedVersion = await latestVersion(writes, edit.envelopeId);
			if (expectedVersion === null)
				throw new Error("The device knows no version of the envelope");
			try {
				await base.undo(
					{ ...ref, envelope: { ...edit, expectedVersion } },
					key,
				);
			} catch (error) {
				if (budgetRefusalOf(error)?.reason === PARKED_UNDO_NEWER_FIRST)
					newerFirst = true;
				throw error;
			}
		},
	};
	return undoSaved({
		outbox,
		api,
		transport,
		clientId,
		refuse: async () => {
			const { open, acked } = await outbox.snapshot();
			const all = [...open, ...acked];
			const entry = all.find((e) => e.clientId === clientId);
			const lane = entry?.targetId ?? undoFor(clientId)?.target;
			// Fail closed: with no lane, nothing says no later edit stands on it.
			if (!lane || envelopeLaneOf(lane) === null) return true;
			const later = all.filter(
				(e) =>
					e.targetId === lane &&
					e.clientId !== clientId &&
					(entry === undefined || (e.seq ?? 0) > (entry.seq ?? 0)),
			);
			if (later.length > 0) {
				newerFirst = true;
				return true;
			}
			if (!entry || !open.includes(entry)) return false;
			return (await writes.discardEnvelopeEdit(clientId)).kind === "dependent";
		},
	}).then((result) =>
		result === "failed" && newerFirst ? "newer_first" : result,
	);
}
