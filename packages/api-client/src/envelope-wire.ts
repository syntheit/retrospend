import { budgetRefusalOf } from "./budget-wire";
import type { RetrospendClient } from "./index";

// The wire of the queued envelope edits (contract 1.20.0): a set-target, and a
// rename or regroup, each under the change id the device booked it under and
// checked against the envelope's version, and the undo of a sent edit. The
// answer's own version is what an ack adopts: the device never counts the
// server's. Here, next to the client, so the phone's sender and the server's
// tests send the same calls.

/**
 * The outbox entities of the two edits. A copy of the engine's
 * (ENVELOPE_TARGET_ENTITY, ENVELOPE_UPDATE_ENTITY in envelope-edit-local.ts),
 * which stays out of a release bundle: deviceEnvelopeEdits.test holds them
 * equal. They differ because the queue treats them differently: a rename or a
 * regroup leaves the budget alone, a target does not (outbox-chain.ts).
 */
export const ENVELOPE_TARGET_ENTITY = "envelopeTarget";
export const ENVELOPE_UPDATE_ENTITY = "envelopeUpdate";
export const ENVELOPE_ENTITIES = [
	ENVELOPE_TARGET_ENTITY,
	ENVELOPE_UPDATE_ENTITY,
] as const;

/** What an outbox entry for these writes holds (the phone's `OutboxEntry` has more). */
export interface EnvelopeEntry {
	/** The change id: also the Idempotency-Key, and what names the edit for its undo. */
	clientId: string;
	entity: string;
	kind: string;
	baseVersion: unknown;
	payload: unknown;
}

/** What the call takes beyond the body: the idempotency key and the abort signal. */
export interface EnvelopeCallOptions {
	context: { idempotencyKey: string };
	signal: AbortSignal;
}

/**
 * The undo token ("" when the server answered none) and the version the answer
 * named for the envelope, as text. A server that names none (it should not)
 * leaves it out: an edit chained after this one is then parked, never stamped
 * with a version that was guessed.
 */
export interface EnvelopeAnswer {
	undo: string;
	version?: string;
}

const optionalVersion = (version: unknown): { version?: string } =>
	Number.isSafeInteger(version) ? { version: String(version) } : {};

type Body<T> = T extends (input: infer I, ...rest: never[]) => unknown
	? I
	: never;

/** Whether `entry` is one `dispatchEnvelope` sends. */
export const isEnvelopeEntry = (
	entry: Pick<EnvelopeEntry, "entity">,
): boolean => (ENVELOPE_ENTITIES as readonly string[]).includes(entry.entity);

/** What an envelope entry keeps for the phone and never sends: the envelope's name for the Sync issues row. */
export const ENVELOPE_PAYLOAD_LABELS = ["title"] as const;

/**
 * The fields each edit sends, and nothing else: a set-target names its kind
 * and target, a rename or regroup its name (only when it changed: a name sent
 * is a rename and moves the version, even when it is the same text) and group.
 * Never an icon, a color or the categories (the device does not edit them).
 */
export const ENVELOPE_TARGET_FIELDS = ["kind", "target"] as const;
export const ENVELOPE_UPDATE_FIELDS = ["name", "groupId"] as const;

function pick(
	payload: Record<string, unknown>,
	fields: readonly string[],
): Record<string, unknown> {
	return Object.fromEntries(
		fields.flatMap((f) => (f in payload ? [[f, payload[f]]] : [])),
	);
}

/**
 * The version the entry was based on (a chained entry took its predecessor's
 * answered version), as the whole number the route takes; null when it names
 * none, so an edit is never sent unchecked.
 */
export function envelopeVersionOf(
	entry: Pick<EnvelopeEntry, "baseVersion">,
): number | null {
	const base = entry.baseVersion;
	if (typeof base !== "string" || !/^\d+$/.test(base)) return null;
	const version = Number(base);
	return Number.isSafeInteger(version) ? version : null;
}

/** The envelope and the fields an entry sends, or null when its payload is not a body the route takes. */
export function envelopeBodyOf(
	entry: Pick<EnvelopeEntry, "entity" | "payload">,
): { envelopeId: string; fields: Record<string, unknown> } | null {
	const payload = entry.payload;
	if (typeof payload !== "object" || payload === null || Array.isArray(payload))
		return null;
	const body = payload as Record<string, unknown>;
	const envelopeId = body.envelopeId;
	if (typeof envelopeId !== "string" || envelopeId === "") return null;
	if (entry.entity === ENVELOPE_TARGET_ENTITY) {
		const fields = pick(body, ENVELOPE_TARGET_FIELDS);
		// A kind and a target (null for NONE) go together: the route refuses one without the other.
		return typeof fields.kind === "string" && "target" in fields
			? { envelopeId, fields }
			: null;
	}
	if (entry.entity === ENVELOPE_UPDATE_ENTITY) {
		const fields = pick(body, ENVELOPE_UPDATE_FIELDS);
		return Object.keys(fields).length > 0 ? { envelopeId, fields } : null;
	}
	return null;
}

/**
 * A set-target, or a rename or regroup, written under the entry's client id
 * (a re-based entry has a new one) and checked against the version the entry
 * was based on. A body the route does not take, or an entry with no version,
 * throws before any request.
 */
export async function dispatchEnvelope(
	api: RetrospendClient,
	entry: EnvelopeEntry,
	options: EnvelopeCallOptions,
): Promise<EnvelopeAnswer> {
	const body = envelopeBodyOf(entry);
	if (!body) throw new Error(`An envelope edit needs a body it can send`);
	const expectedVersion = envelopeVersionOf(entry);
	if (expectedVersion === null)
		throw new Error("An envelope edit needs the version it read");
	const input = {
		...body.fields,
		id: entry.clientId,
		envelopeId: body.envelopeId,
		expectedVersion,
	};
	if (entry.entity === ENVELOPE_TARGET_ENTITY) {
		const done = await api.budget.setTarget(
			input as Body<typeof api.budget.setTarget>,
			options,
		);
		return {
			undo: done.undo ?? "",
			...optionalVersion(done.result.version),
		};
	}
	const done = await api.budget.updateEnvelope(
		input as Body<typeof api.budget.updateEnvelope>,
		options,
	);
	return {
		undo: done.undo ?? "",
		...optionalVersion(done.result.version),
	};
}

/**
 * The undo of a sent edit, by its change id and the version the device last
 * knew of the envelope (never the edit's own answered version, which goes
 * stale once a newer edit is undone). Answers the envelope's version after the
 * undo, or null when the server had undone it already (a lost answer, or
 * another device): the envelope is back either way, so that is a done undo.
 * `budget_undo_newer_first` and `budget_envelope_changed` are thrown.
 */
export async function undoEnvelopeChange(
	api: RetrospendClient,
	input: { changeId: string; expectedVersion: number },
	options: EnvelopeCallOptions,
): Promise<number | null> {
	try {
		const done = await api.budget.undoChange(
			{ id: input.changeId, expectedVersion: input.expectedVersion },
			options,
		);
		return done.result.version;
	} catch (error) {
		if (budgetRefusalOf(error)?.reason !== "budget_already_undone") throw error;
		return null;
	}
}

/** The dry run of an edit as re-based on a pulled version (Try again shows it before it is sent). */
export function previewEnvelope(
	api: RetrospendClient,
	input: {
		entity: string;
		fields: Record<string, unknown>;
		changeId: string;
		envelopeId: string;
		expectedVersion: number;
	},
	options: { signal: AbortSignal },
) {
	const body = {
		...input.fields,
		id: input.changeId,
		envelopeId: input.envelopeId,
		expectedVersion: input.expectedVersion,
	};
	return input.entity === ENVELOPE_TARGET_ENTITY
		? api.budget.previewSetTarget(
				body as Body<typeof api.budget.previewSetTarget>,
				options,
			)
		: api.budget.previewUpdateEnvelope(
				body as Body<typeof api.budget.previewUpdateEnvelope>,
				options,
			);
}
