import type { RetrospendClient } from "@retrospend/api-client";
import type {
	CategoryCreateBody,
	CategoryOp,
	CategoryRefusalReason,
	CategoryUpdateBody,
} from "@retrospend/engine/device";
import type { DeviceWrites } from "@/data/device-engine";
import { newClientId } from "@/data/ids";
import type { Outbox } from "@/data/outbox";
import { waitsFor } from "@/data/outbox-chain";
import { transportFor } from "@/data/transport";
import {
	chainBase,
	chainGate,
	deviceOf,
	exclusive,
	flushThenOutcome,
	type UndoResult,
	undoSaved,
} from "@/features/entry/queue";
import { type UndoRef, undoFor } from "@/features/entry/send";

// A person's category create or edit under the dev flag, when the server says
// it takes them (features.categoryWrites): the device books it over the writes
// still waiting, the entry carries the client id it booked under and the
// version it was based on, and one flush sends it. Offline it waits on the
// phone. Without the flag, or when the device cannot book it (a pulled row with
// no version, a name it already holds, no rows), nothing is queued and the
// caller writes online as before. The name rides in the entry's payload and in
// the request, never in the device's booking (the outbox keeps no text there).

/** What a category write needs of the engine, the outbox and the server. */
export interface CategoryDevice {
	api: RetrospendClient;
	outbox: Outbox;
	writes: DeviceWrites;
	/** `categoryWritesOn`: whether the server takes these writes. */
	categoryWrites: boolean;
}

/** Where a category write ended up. Nothing is queued for the last six. */
export type CategoryAnswer =
	/** The server has it; the token undoes it. */
	| { settled: "synced"; clientId: string; undo: UndoRef | null }
	/** Waiting on this phone for a connection. */
	| { settled: "queued"; clientId: string }
	/** The server refused it: it stays under Couldn't sync. */
	| { settled: "parked"; clientId: string }
	/** The device cannot book it (no engine ready, a refusal only the server decides): write it online. */
	| { settled: "online" }
	/** The device refused it (a name taken, an id taken, "Sync first"): said to the person, never written online. */
	| { settled: "refused"; reason: CategoryRefusalReason }
	/** An earlier write to this category began a send: it may be on the server. */
	| { settled: "busy" }
	/** An earlier write to this category is parked: Couldn't sync resolves it first. */
	| { settled: "blocked" }
	/** Neither the screen nor the device has the category's version: never guessed. */
	| { settled: "unreadable" }
	/** The edit names nothing the category does not already have. */
	| { settled: "unchanged" };

/**
 * What the screen showed of the category when the person opened the sheet: its
 * version and its name. The write is checked against the version, not against
 * the device's copy at Save, so a pull that lands another device's change
 * while the sheet is open makes the write park instead of overwriting it. A
 * name the person typed that equals this one is no rename.
 */
export interface SeenCategory {
	version: number;
	name: string;
}

/** The fields an edit names: only what changed (`name` only for a rename). */
export type CategoryChanges = Omit<
	CategoryUpdateBody,
	"id" | "expectedVersion" | "kind"
>;

async function sendOnce(
	device: CategoryDevice,
	clientId: string,
): Promise<CategoryAnswer> {
	const sent = await flushThenOutcome({
		outbox: device.outbox,
		api: device.api,
		transport: transportFor(device.api),
		clientId,
	});
	return sent.status === "synced"
		? { settled: "synced", clientId, undo: sent.undo }
		: { settled: sent.status, clientId };
}

/**
 * A write the device did not book: refused by its own rules (said, never
 * written online, so an offline phone never ends in "Couldn't save"), or
 * unbookable (the server decides).
 */
async function unbooked(
	writes: DeviceWrites,
	op: CategoryOp,
): Promise<CategoryAnswer> {
	const reason = await writes.categoryRefusal(op).catch(() => null);
	return reason ? { settled: "refused", reason } : { settled: "online" };
}

/**
 * A new category, booked and queued under `body.id`, which is the entry's
 * client id and the category's id, so the server's row and the phone's are one.
 */
export async function createCategoryOnDevice(
	device: CategoryDevice,
	body: CategoryCreateBody,
): Promise<CategoryAnswer> {
	if (!device.categoryWrites) return { settled: "online" };
	const { outbox, writes } = device;
	const id = body.id;
	const queued = await exclusive(
		outbox,
		async (): Promise<CategoryAnswer | null> => {
			if ((await outbox.all()).some((e) => e.clientId === id)) return null;
			const op: CategoryOp = { kind: "categoryCreate", body };
			const booked = await writes.book(op);
			if (!booked) return unbooked(writes, op);
			await outbox.enqueue({
				clientId: id,
				entity: "categories",
				kind: "create",
				targetId: id,
				baseVersion: null,
				payload: body,
				device: deviceOf(booked),
			});
			await writes.refresh().catch(() => undefined);
			return null;
		},
	);
	return queued ?? sendOnce(device, id);
}

/**
 * An edit of the fields `changes` names, chained after the category's last
 * waiting entry or based on `opened`, the version the screen read (the
 * device's own copy when the screen has none). With neither it is
 * "unreadable": a write sent with no version would overwrite unchecked. A
 * `name` equal to the one the screen showed is dropped: the server never
 * compares names, so sending it would move the version and park another
 * device's edit for nothing.
 */
export async function writeCategoryOnDevice(input: {
	device: CategoryDevice;
	id: string;
	changes: CategoryChanges;
	/** What the screen read; null when it read none (offline with no copy), and the device's own is used. Required, so a sheet cannot forget it. */
	opened: SeenCategory | null;
	/** What the Sync issues row calls it (the name after the edit): kept in the payload and never sent. */
	title?: string;
}): Promise<CategoryAnswer> {
	const { device, id, opened, title } = input;
	if (!device.categoryWrites) return { settled: "online" };
	const { outbox, writes } = device;
	const named: CategoryChanges =
		opened && input.changes.name === opened.name
			? { ...input.changes, name: undefined }
			: input.changes;
	const body = Object.fromEntries(
		Object.entries(named).filter(([, v]) => v !== undefined),
	);
	if (Object.keys(body).length === 0) return { settled: "unchanged" };
	const queued = await exclusive(
		outbox,
		async (): Promise<CategoryAnswer | string> => {
			const gate = chainGate(await outbox.all(), id);
			if (gate.status !== "open")
				return { settled: gate.status === "parked" ? "blocked" : "busy" };
			const op: CategoryOp = {
				kind: "categoryUpdate",
				body: { id, ...body },
			};
			const booked = await writes.book(op);
			if (!booked) return unbooked(writes, op);
			const version = opened?.version ?? booked.categoryBase?.version ?? null;
			const base = chainBase(
				gate.earlier,
				version === null ? null : String(version),
			);
			if (!base) return { settled: "unreadable" };
			const clientId = newClientId();
			await outbox.enqueue({
				clientId,
				entity: "categories",
				kind: "update",
				targetId: id,
				baseVersion: base,
				payload: { id, ...body, ...(title !== undefined ? { title } : {}) },
				device: deviceOf(booked),
			});
			await writes.refresh().catch(() => undefined);
			return clientId;
		},
	);
	return typeof queued === "string" ? sendOnce(device, queued) : queued;
}

/**
 * Takes a category write back, only while nothing the phone holds depends on
 * it. Refused ("failed", no request, nothing removed) when
 * - another entry waits for it (an expense or template filed under the
 *   category it made or edited), sent or not, or
 * - it is a create and any write the phone holds files an expense or a
 *   template under the category (the server would delete the category under
 *   the dependent that is still on its way: `category.uncreate` counts only
 *   what the server holds), before or after the create was sent.
 * Then the one undo path of every write: never sent, it leaves the outbox;
 * sent, the answer's token takes it back (a create's `category.uncreate`,
 * refused by the server while anything holds the category; an edit's
 * `category.revert`, which moves the version again, so the phone's copy is the
 * server's only after the next pull and an edit made before it parks).
 */
export function undoCategoryOnDevice(input: {
	device: CategoryDevice;
	clientId: string;
}): Promise<UndoResult> {
	const { device, clientId } = input;
	const { outbox, writes } = device;
	return undoSaved({
		outbox,
		api: device.api,
		transport: transportFor(device.api),
		clientId,
		refuse: async () => {
			const { open, acked } = await outbox.snapshot();
			if (open.some((e) => waitsFor(e, clientId))) return true;
			const entry = [...open, ...acked].find((e) => e.clientId === clientId);
			// An entry a pull already retired is judged by what the sender noted.
			const known = undoFor(clientId);
			const kind = entry?.kind ?? known?.kind;
			const target = entry?.targetId ?? known?.target;
			// Fail closed: with neither, nothing says it is not a create that is held.
			if (!kind || !target) return true;
			return kind === "create" ? writes.categoryHeld(target) : false;
		},
	});
}
