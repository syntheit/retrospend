import type { RetrospendClient } from "@retrospend/api-client";
import {
	ENVELOPE_TARGET_ENTITY,
	envelopeBodyOf,
	envelopeVersionOf,
	isEnvelopeEntry,
	previewEnvelope,
} from "@retrospend/api-client/envelope-wire";
import { envelopeLaneOf } from "@retrospend/domain/envelope/envelope-lane";
import type { EnvelopeOp } from "@retrospend/engine/device";
import type { DeviceWrites } from "@/data/device-engine";
import { newClientId } from "@/data/ids";
import type { Outbox, OutboxEntry } from "@/data/outbox";
import type { PreviewDto } from "@/features/entry/preview";
import { deviceOf, exclusive } from "@/features/entry/queue";
import { PARKED_ENVELOPE_CHANGED } from "@/features/entry/send";
import { baseOfBooked, payloadOfEdit } from "./deviceEnvelopeEdits";

// Try again on a parked envelope edit that met another device's change
// (budget_envelope_changed), lost the entry it was chained to, had no stamp or
// met a key held for another request: the same named fields are saved again
// over the envelope as the last pull left it, a new write under a new change
// id, checked against the pulled version and previewed before it is sent. An
// edit names only what the person changed, so nothing the other device changed
// is put back. A plain requeue would send the same stale version again, so a
// refused-for-version edit is never re-based on a version that is not newer
// than the one it was sent with: the pull that shows the change comes first.

export interface EnvelopeRebasePlan {
	/** The wire entity of the edit (a target or a rename or regroup). */
	entity: string;
	envelopeId: string;
	/** The fields the edit sends (the wire's own pick: kind and target, or name and group). */
	fields: Record<string, unknown>;
	/** The pulled version the new write is checked against. */
	version: number;
}

/** The booking of the plan under the change id `id`: the fields as the edit named them, the pulled version as the guard. */
function opOf(plan: EnvelopeRebasePlan, id: string): EnvelopeOp {
	const body = {
		...plan.fields,
		id,
		envelopeId: plan.envelopeId,
		expectedVersion: plan.version,
	};
	return plan.entity === ENVELOPE_TARGET_ENTITY
		? ({ kind: "setTarget", body } as EnvelopeOp)
		: ({ kind: "updateEnvelope", body } as EnvelopeOp);
}

/** The later entries of the lane of `old`, which are re-based on their own once it is replaced. */
const laterInLane = (all: readonly OutboxEntry[], old: OutboxEntry) =>
	all.filter(
		(e) => e.targetId === old.targetId && (e.seq ?? 0) > (old.seq ?? 0),
	);

/**
 * What Try again would save, or null when it cannot be: not a parked envelope
 * edit, the envelope is not in the pulled store (or has no version), a body
 * that does not read, or a version refusal with no newer version pulled yet.
 */
export async function planEnvelopeRebase(input: {
	outbox: Outbox;
	writes: DeviceWrites;
	clientId: string;
}): Promise<EnvelopeRebasePlan | null> {
	const entry = (await input.outbox.all()).find(
		(e) => e.clientId === input.clientId,
	);
	if (entry?.state !== "conflict" || !isEnvelopeEntry(entry)) return null;
	const envelopeId = envelopeLaneOf(entry.targetId);
	const body = envelopeBodyOf(entry);
	if (!envelopeId || !body || body.envelopeId !== envelopeId) return null;
	const seen = await input.writes.storedEnvelope(envelopeId);
	if (!seen) return null;
	// Sending the version it was refused for again could only be refused again:
	// the pull that shows the other change has to come first.
	const sent = envelopeVersionOf(entry);
	if (
		entry.lastError === PARKED_ENVELOPE_CHANGED &&
		sent !== null &&
		seen.version <= sent
	)
		return null;
	return {
		entity: entry.entity,
		envelopeId,
		fields: body.fields,
		version: seen.version,
	};
}

/** The server's dry run of the re-based write, against the pulled version. */
export function previewEnvelopeRebase(
	api: RetrospendClient,
	plan: EnvelopeRebasePlan,
	options: { signal: AbortSignal },
): Promise<PreviewDto> {
	return previewEnvelope(
		api,
		{
			entity: plan.entity,
			fields: plan.fields,
			changeId: newClientId(),
			envelopeId: plan.envelopeId,
			expectedVersion: plan.version,
		},
		options,
	) as Promise<PreviewDto>;
}

/**
 * Swaps the parked entry for the re-based one: a fresh change id, the same
 * envelope lane, the pulled version as its base, and the device's booking of
 * it. Later edits of the lane are parked by the swap and re-based on their own.
 * Null when the entry is not parked any more, or the device does not book it
 * (the envelope changed so that it is refused, or it is the server's now):
 * nothing is swapped on a guess.
 */
export function commitEnvelopeRebase(input: {
	outbox: Outbox;
	writes: DeviceWrites;
	clientId: string;
	plan: EnvelopeRebasePlan;
}): Promise<string | null> {
	const { outbox, writes, clientId, plan } = input;
	return exclusive(outbox, async () => {
		const all = await outbox.all();
		const old = all.find((e) => e.clientId === clientId);
		if (old?.state !== "conflict") return null;
		const next = newClientId();
		// Booked as if the entry it replaces, and the edits chained after it, were not there.
		const answer = await writes.bookEnvelopeEdit(opOf(plan, next), {
			envelopeEdits: true,
			replacing: [
				old.clientId,
				...laterInLane(all, old).map((e) => e.clientId),
			],
		});
		if (answer.kind !== "booked") return null;
		const baseVersion = baseOfBooked(answer.booked);
		if (baseVersion === null) return null;
		// The name the row shows stays on the new entry; it is never sent.
		const title = (old.payload as { title?: unknown } | null)?.title;
		await outbox.replace(clientId, {
			clientId: next,
			entity: old.entity,
			kind: old.kind,
			targetId: old.targetId,
			baseVersion,
			payload: payloadOfEdit(
				{ ...plan.fields, id: next, envelopeId: plan.envelopeId },
				typeof title === "string" ? title : undefined,
			),
			...(answer.booked.chainOn?.length
				? { chainOn: answer.booked.chainOn }
				: {}),
			device: deviceOf(answer.booked),
		});
		await writes.refresh().catch(() => undefined);
		return next;
	});
}

/**
 * What Try again offers for a parked envelope edit: the server's dry run of the
 * re-based write, and the save that swaps the entry and sends it (`done`
 * flushes and says whether the server took it). Null when it cannot be
 * previewed: nothing is sent unseen.
 */
export async function envelopeOffer(input: {
	outbox: Outbox;
	api: RetrospendClient;
	writes: DeviceWrites;
	clientId: string;
	options: { signal: AbortSignal };
	done: (next: string) => Promise<boolean>;
}) {
	const { outbox, api, writes, clientId, options } = input;
	const plan = await planEnvelopeRebase({ outbox, writes, clientId });
	if (!plan) return null;
	const diff = await previewEnvelopeRebase(api, plan, options);
	return {
		kind: "update" as const,
		diff,
		save: async () => {
			const next = await commitEnvelopeRebase({
				outbox,
				writes,
				clientId,
				plan,
			});
			return next ? input.done(next) : false;
		},
	};
}
