import { ENVELOPE_UPDATE_ENTITY } from "@retrospend/api-client/envelope-wire";
import { envelopeLaneOf } from "@retrospend/domain/envelope/envelope-lane";
import type { PendingEntry, PendingSource } from "@retrospend/engine/device";
import type { AckedEntry, Outbox, OutboxEntry } from "./outbox";

// The outbox and the acked list as the device engine's PendingSource. The
// engine reads `entries()` in the middle of a read or a pull and cannot wait,
// so the adapter keeps the last snapshot; the phone calls `refresh()` after
// each enqueue, flush, retire and pull it wants the engine to see.

/**
 * The name a category entry gives its category, read from the entry's payload
 * for the engine's overlay and held in memory only: no `change` of the entry
 * keeps it. A create names one, a rename names one, any other edit names none
 * (the name the store holds then stands).
 */
function categoryNamesOf(
	entry: OutboxEntry | AckedEntry,
): { categoryNames: Readonly<Record<string, string>> } | null {
	if (entry.entity !== "categories") return null;
	const name = (entry.payload as { name?: unknown } | null)?.name;
	return typeof name === "string"
		? { categoryNames: { [entry.targetId]: name } }
		: null;
}

/**
 * The name a queued rename gives its envelope, read from the entry's payload
 * for the engine's overlay and held in memory only, like `categoryNames`: no
 * `change` of the entry keeps it. A regroup names none (the stored name
 * stands), and the envelope is the one the entry's lane names.
 */
function envelopeNamesOf(
	entry: OutboxEntry | AckedEntry,
): { envelopeNames: Readonly<Record<string, string>> } | null {
	if (entry.entity !== ENVELOPE_UPDATE_ENTITY) return null;
	const envelopeId = envelopeLaneOf(entry.targetId);
	const name = (entry.payload as { name?: unknown } | null)?.name;
	return envelopeId !== null && typeof name === "string"
		? { envelopeNames: { [envelopeId]: name } }
		: null;
}

/**
 * An entry as the engine reads it. An entry the device did not book has no
 * rows but is kept: its payload still names the category it files into, and
 * the create-undo guard must see it (a write never booked, or refused, is
 * still on its way to the server).
 */
function pendingOf(entry: OutboxEntry | AckedEntry): PendingEntry {
	const { device } = entry;
	return {
		clientId: entry.clientId,
		entity: entry.entity,
		targetId: entry.targetId,
		payload: entry.payload,
		bookedAt: device?.bookedAt ?? Date.parse(entry.createdAt),
		changes: device?.changes ?? [],
		changed: device?.changed ?? [],
		parked: entry.state === "conflict",
		...categoryNamesOf(entry),
		...envelopeNamesOf(entry),
		...(device?.unbooked ? { unbooked: device.unbooked } : {}),
		...("ack" in entry ? { ack: entry.ack } : {}),
	};
}

export interface OutboxPending extends PendingSource {
	/** Reads both lists again. */
	refresh(): Promise<void>;
	/** Resolves when the retires the engine asked for have reached the store. */
	idle(): Promise<void>;
}

export function createPendingSource(outbox: Outbox): OutboxPending {
	let list: PendingEntry[] = [];
	let writes: Promise<unknown> = Promise.resolve();
	return {
		entries: () => list,
		refresh: async () => {
			const { open, acked } = await outbox.snapshot();
			list = [...open, ...acked]
				.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
				.map(pendingOf);
		},
		retire(clientIds) {
			const gone = new Set(clientIds);
			list = list.filter((e) => !gone.has(e.clientId));
			// A failed delete leaves the entry on disk: the first pull after the
			// next load retires it again, so the failure costs nothing.
			writes = writes.then(() => outbox.retire(clientIds)).catch(() => {});
		},
		takeLeft: () =>
			outbox
				.takeLeft()
				.map(({ entry, code }) => ({ entry: pendingOf(entry), code })),
		idle: async () => {
			await writes;
		},
	};
}
