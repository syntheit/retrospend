import type { RetrospendClient } from "@retrospend/api-client";
import type { DeviceWrites } from "@/data/device-engine";
import type { Outbox } from "@/data/outbox";
import { transportFor } from "@/data/transport";
import {
	chainBase,
	chainGate,
	deviceOf,
	exclusive,
	flushThenOutcome,
	type QueuedChange,
} from "@/features/entry/queue";
import {
	type RecurringPayload,
	recurringPayloadOf,
	SEND_TIMEOUT_MS,
	type UndoRef,
} from "@/features/entry/send";
import {
	type SettleInput,
	type SettleKind,
	settleOpOf,
} from "@/features/entry/settleOp";
import type { RecurringItem } from "./source";

// A person's confirm or skip of a recurring expense under the dev flag: the
// device books it and previews it (held against the server's dry run, never
// shown), the write waits in the outbox with the template's version as its
// stamp, and one flush sends it. Offline it stays on the phone; Undo takes it
// back out, or through the server once it was sent. With the flag off none of
// this runs: `useSettleDevice` is null and the sheets write to API v1 as ever.

/** What a settle needs of the engine, the outbox and the server. */
export interface SettleDevice {
	api: RetrospendClient;
	outbox: Outbox;
	writes: DeviceWrites;
}

/** Only the preview compare reads this id: the booking is thrown away. */
const PREVIEW_EXPENSE_ID = "preview";

/**
 * The server's dry run, which the sheet shows, with the device's own preview
 * held against it (nothing is shown from it and it never waits). Offline this
 * throws, and the sheet lets Save queue without a dry run.
 */
export function previewSettle(
	device: SettleDevice,
	kind: SettleKind,
	input: SettleInput,
) {
	return withTimeout(async (options) => {
		const { recurring } = device.api;
		const diff =
			kind === "skip"
				? await recurring.previewSkip(input, options)
				: await recurring.previewConfirm(input, options);
		void device.writes
			.comparePreview(settleOpOf(kind, input, PREVIEW_EXPENSE_ID), diff)
			.catch(() => undefined);
		return diff;
	});
}

/** A dry run that gives up when no answer comes, so an offline sheet does not wait on it. */
export async function withTimeout<T>(
	run: (options: { signal: AbortSignal }) => Promise<T>,
): Promise<T> {
	const timeout = new AbortController();
	const timer = setTimeout(() => timeout.abort(), SEND_TIMEOUT_MS);
	try {
		return await run({ signal: timeout.signal });
	} finally {
		clearTimeout(timer);
	}
}

/** Where a settle ended up. Nothing is queued for `busy`, `blocked`, `unreadable` and `pending`. */
export type SettleAnswer =
	/** The server has it; the token undoes it (null when it answered without one). */
	| { settled: "synced"; clientId: string; undo: UndoRef | null }
	/** Waiting on this phone for a connection. */
	| { settled: "queued"; clientId: string }
	/** The server refused it: it stays under Couldn't sync. */
	| { settled: "parked"; clientId: string }
	/** Wealth only (a transfer delete while another write names the transfer): the settle toast says it is still sending. */
	| { settled: "busy" }
	/** An earlier write to this template is parked: Couldn't sync resolves it first. */
	| { settled: "blocked" }
	/** Neither the screen nor the device has a version of the template: never guessed. */
	| { settled: "unreadable" }
	/** This period already has a write waiting on the phone. */
	| { settled: "pending" };

export const isSettled = (out: object): out is SettleAnswer => "settled" in out;

/**
 * Queues one settle, chained after the template's last waiting entry or based
 * on the version the screen read (the device's pulled one when the screen has
 * none). The entry's client id is its idempotency key and the posted expense's
 * id; a retry of the same write finds it already queued.
 */
function queueSettle(input: {
	device: SettleDevice;
	kind: SettleKind;
	body: SettleInput;
	clientId: string;
	opened: string | null;
	title: string;
	currency: string;
}): Promise<QueuedChange | { status: "samePeriod" }> {
	const { device, kind, body, clientId, opened, title, currency } = input;
	const { outbox, writes } = device;
	return exclusive(outbox, async () => {
		const all = await outbox.all();
		if (all.some((e) => e.clientId === clientId))
			return { status: "queued", clientId };
		const gate = chainGate(all, body.id);
		if (gate.status !== "open") return { status: gate.status };
		// One period is settled once: another entry for it can only be refused later.
		if (
			all.some(
				(e) =>
					e.targetId === body.id && recurringPayloadOf(e)?.dueAt === body.dueAt,
			)
		)
			return { status: "samePeriod" };
		const booked = await writes.book(settleOpOf(kind, body, clientId));
		const base = chainBase(gate.earlier, opened ?? booked?.base ?? null);
		if (!base) return { status: "unreadable" };
		const payload: RecurringPayload = {
			dueAt: body.dueAt,
			title,
			currency,
			...(body.amount !== undefined ? { amount: body.amount } : {}),
			...(body.paidOn !== undefined ? { paidOn: body.paidOn } : {}),
		};
		await outbox.enqueue({
			clientId,
			entity: "recurring",
			kind,
			targetId: body.id,
			baseVersion: base,
			payload,
			...(booked ? { device: deviceOf(booked) } : {}),
		});
		await writes.refresh().catch(() => undefined);
		return { status: "queued", clientId };
	});
}

/** The save: books it on the device, queues it, and sends it once (the flush answers `queued` offline). */
export async function settleOnDevice(input: {
	device: SettleDevice;
	kind: SettleKind;
	body: SettleInput;
	/** The sheet's key for this body: the entry's client id. */
	clientId: string;
	item: RecurringItem;
}): Promise<SettleAnswer> {
	const { device, kind, body, clientId, item } = input;
	const queued = await queueSettle({
		device,
		kind,
		body,
		clientId,
		opened: item.updatedAt,
		title: item.title,
		currency: item.amount.currency,
	});
	if (queued.status !== "queued")
		return {
			settled:
				queued.status === "parked"
					? "blocked"
					: queued.status === "samePeriod"
						? "pending"
						: "unreadable",
		};
	const sent = await flushThenOutcome({
		outbox: device.outbox,
		api: device.api,
		transport: transportFor(device.api),
		clientId,
	});
	if (sent.status === "synced")
		return { settled: "synced", clientId, undo: sent.undo };
	return { settled: sent.status === "queued" ? "queued" : "parked", clientId };
}
