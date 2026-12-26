import type { RetrospendClient } from "@retrospend/api-client";
import {
	BUDGET_ENTITY,
	budgetTargetOf,
	isBudgetEntry,
} from "@retrospend/api-client/budget-wire";
import { isEnvelopeEntry } from "@retrospend/api-client/envelope-wire";
import { envelopeLaneOf } from "@retrospend/domain/envelope/envelope-lane";
import type {
	BookedWrite,
	WriteBody,
	WriteOp,
} from "@retrospend/engine/device";
import type { DeviceWrites } from "@/data/device-engine";
import { deviceWrites } from "@/data/deviceWrites";
import { newClientId } from "@/data/ids";
import type {
	BaseVersion,
	DeviceBooking,
	NewOutboxEntry,
	Outbox,
	OutboxEntry,
} from "@/data/outbox";
import { targetsWithEntries } from "@/data/outbox-chain";
import { type FlushOptions, flushOutbox } from "@/data/sync";
import { failureOf } from "@/lib/failure";
import { chainOnFor } from "./categoryChain";
import type { PendingWrite } from "./draft";
import {
	createEntrySender,
	entryOutbox,
	isEntryEntity,
	notStored,
	SEND_TIMEOUT_MS,
	type SenderOptions,
	type Transport,
	type UndoRef,
	undoFor,
	undoKey,
} from "./send";
import { serverGate } from "./sendGate";
import { releaseSent, retainSent } from "./sentRetain";

// Save and Undo for the composers. Every write goes through the outbox first
// (the phone is offline-first), then one flush tries to send it: online it
// ends with the server's undo token, offline it waits in the outbox.
//
// One thing may touch the outbox's entries at a time: a flush (from Save, the
// foreground, the network coming back) or an Undo. Without that, Undo could
// delete an entry whose send is in flight, and the server would keep a write
// the person took back.

// Keyed by the outbox's account scope: the app and a background task each make
// their own Outbox over the same stored entries, and must not interleave.
const queues = new Map<string, Promise<unknown>>();

/** Runs `task` after everything queued before it on this account's outbox has ended. */
export function exclusive<T>(
	outbox: Pick<Outbox, "scope">,
	task: () => Promise<T>,
): Promise<T> {
	const before = queues.get(outbox.scope) ?? Promise.resolve();
	const run = before.then(task, task);
	queues.set(
		outbox.scope,
		run.catch(() => undefined),
	);
	return run;
}

/**
 * Takes a waiting entry out of the outbox (a delete, or an edit that will
 * write it again), alone on the outbox so no send of it is in flight. Null
 * when it is gone already: a flush sent it first, and the server has it.
 */
export function takeFromOutbox(
	outbox: Outbox,
	clientId: string,
	/**
	 * Only an entry that never began a send. With the device engine on, an
	 * entry whose answer may be lost cannot be folded into an edit or dropped
	 * by a delete: the server may hold it, and nothing here chains a write to
	 * it until the sender can read the row back.
	 */
	unsentOnly = false,
): Promise<OutboxEntry | null> {
	return exclusive(outbox, async () => {
		const entry = (await outbox.all()).find((e) => e.clientId === clientId);
		if (!entry || (unsentOnly && entry.attempts > 0)) return null;
		await outbox.discard(clientId);
		return entry;
	});
}

/**
 * Puts an entry taken from the outbox back (the person undid a delete). It
 * keeps its key, its booking, its sealed request and the count of sends that
 * began: one that may have landed is resent as it was (never sealed again under
 * the same key) and is not taken for one the server never saw.
 */
export function putBackInOutbox(
	outbox: Outbox,
	entry: OutboxEntry,
): Promise<OutboxEntry> {
	return exclusive(outbox, () =>
		outbox.enqueue({
			clientId: entry.clientId,
			entity: entry.entity,
			kind: entry.kind,
			targetId: entry.targetId,
			baseVersion: entry.baseVersion,
			...(entry.chainOn ? { chainOn: entry.chainOn } : {}),
			payload: entry.payload,
			...(entry.device ? { device: entry.device } : {}),
			...(entry.sealed ? { sealed: entry.sealed } : {}),
			attempts: entry.attempts,
		}),
	);
}

type Busy = (outbox: Outbox, seconds: number) => void;
const whenBusy = new Set<Busy>();
/** Told when a run ended because the server asked to come back later, whoever started it. */
export function subscribeBusy(listener: Busy): () => void {
	whenBusy.add(listener);
	return () => void whenBusy.delete(listener);
}

/** One flush of the composers' entries, alone on the outbox. */
export function flushEntries(
	outbox: Outbox,
	api: RetrospendClient,
	transport: Transport,
	options?: Omit<SenderOptions, "keepSealed"> & FlushOptions,
) {
	return exclusive(outbox, async () => {
		const mine = entryOutbox(outbox);
		const before = await mine.pending();
		const writes = deviceWrites(api);
		const pullsBegun = options?.pullsBegun ?? writes?.pullsBegun;
		const send = createEntrySender(transport, {
			gate: serverGate(api),
			...options,
			pullsBegun,
			keepSealed: (clientId, bytes) => outbox.seal(clientId, bytes),
		});
		// Only an entry the server answered "sent" is kept as sent: a retired
		// one (and the poster entries dropped with it) left without the server
		// taking it, and must never show as a write that landed.
		const sent = new Set<string>();
		const report = await flushOutbox(
			mine,
			async (entry) => {
				const result = await send(entry);
				if (result.status === "sent") sent.add(entry.clientId);
				return result;
			},
			{ pullsBegun },
		);
		if (report.after !== undefined)
			for (const tell of [...whenBusy]) tell(outbox, report.after);
		// The engine reads the lists as of the last refresh: it sees the acks of this run.
		await writes?.refresh().catch(() => undefined);
		// What left the outbox was sent: lists hold it until the server's row lands.
		const left = new Set((await outbox.all()).map((e) => e.clientId));
		retainSent(
			before.filter((e) => sent.has(e.clientId) && !left.has(e.clientId)),
		);
		return report;
	});
}

/** What an outbox entry keeps of a booking: the rows and field names, never the base it read. */
export function deviceOf(booked: BookedWrite): DeviceBooking {
	return {
		bookedAt: booked.bookedAt,
		changes: booked.changes,
		changed: booked.changed,
		...(booked.unbooked ? { unbooked: booked.unbooked } : {}),
	};
}

export type SaveOutcome =
	/** The server has it; the token undoes it (null when it answered without one). */
	| { status: "synced"; undo: UndoRef | null }
	/** Waiting on this phone for a connection. */
	| { status: "queued" }
	/** The server refused it. It stays parked on the phone, never dropped. */
	| { status: "parked"; reason: string };

/** How long Save waits for the send before it lets the outbox carry on alone. */
const SAVE_WAIT_MS = SEND_TIMEOUT_MS + 2000;

export interface SaveInput {
	outbox: Outbox;
	api: RetrospendClient;
	write: PendingWrite;
	/** Test seam: the wait for the send. */
	waitMs?: number;
	/** Where the write goes: `transportFor(api)`. */
	transport: Transport;
}

/** Books a create and hands its entry to `put`, which writes it. The caller is alone on the outbox. */
async function writeCreate(
	{ outbox, api, write }: SaveInput,
	put: (entry: NewOutboxEntry) => Promise<unknown>,
	/** The waiting entry this one takes the place of. */
	replaceId?: string,
): Promise<void> {
	const clientId = String(write.body.id);
	// Under the dev flag the device books it first, over the writes still waiting.
	const engine = deviceWrites(api);
	const writes = write.entity === "expenses" ? engine : null;
	const booked = await writes?.book(
		{ kind: "create", body: write.body as unknown as WriteBody },
		replaceId === undefined ? [] : [replaceId],
	);
	// Whatever the entity, one that names a category the phone has not sent waits for it.
	const chain = await chainOnFor(
		outbox,
		engine,
		booked ?? null,
		(write.body as { categoryId?: unknown }).categoryId,
	);
	await put({
		clientId,
		entity: write.entity,
		kind: "create",
		targetId: clientId,
		baseVersion: null,
		payload: write.body,
		...chain,
		...(booked ? { device: deviceOf(booked) } : {}),
	});
	await writes?.refresh().catch(() => undefined);
}

/** The write is on the phone from here on: a list that cannot be read now does not make it a failed save. */
const outcomeOf = (input: SaveInput): Promise<SaveOutcome> =>
	flushThenOutcome({
		...input,
		clientId: String(input.write.body.id),
	}).catch(() => ({ status: "queued" }));

/** Rejects when the write did not reach the phone's outbox: nothing was saved. */
export async function saveEntry(input: SaveInput): Promise<SaveOutcome> {
	const { outbox } = input;
	// Alone on the outbox from the booking to the enqueue: the chain it takes is
	// still true when the entry is written (an Undo of the category cannot slip between).
	await exclusive(outbox, () => writeCreate(input, outbox.enqueue));
	return outcomeOf(input);
}

/**
 * Saves over a waiting entry, which leaves only once the new one is written: a
 * failure keeps it, and a crash never leaves two that could both be sent. Null
 * when it is gone: a flush sent it first (or may have, see `takeFromOutbox`),
 * and this write would not replace anything.
 */
export async function replaceEntry(
	input: SaveInput & { replaceId: string },
): Promise<SaveOutcome | null> {
	const { outbox, api, replaceId } = input;
	const found = await exclusive(outbox, async () => {
		const old = (await outbox.all()).find((e) => e.clientId === replaceId);
		if (!old || (deviceWrites(api) !== null && old.attempts > 0)) return false;
		// The composer keeps the entry's id, unless the person changed its kind.
		const put = async (entry: NewOutboxEntry) => {
			const written =
				entry.clientId === replaceId
					? await outbox.rewrite(entry)
					: await outbox.replace(replaceId, {
							...entry,
							chainOn: entry.chainOn ?? [],
						});
			if (!written) throw new Error("The waiting entry cannot be replaced");
		};
		await writeCreate(input, put, replaceId);
		return true;
	});
	return found ? outcomeOf(input) : null;
}

/**
 * Flushes the outbox once and says where entry `clientId` ended up. The flush
 * may be behind another one; the caller does not wait on a slow network, the
 * entry stays in the outbox and goes when its turn comes.
 */
export async function flushThenOutcome(input: {
	outbox: Outbox;
	api: RetrospendClient;
	transport: Transport;
	clientId: string;
	/** Test seam: the wait for the send. */
	waitMs?: number;
}): Promise<SaveOutcome> {
	const { outbox, api, transport, clientId } = input;
	let timer: ReturnType<typeof setTimeout> | undefined;
	await Promise.race([
		flushEntries(outbox, api, transport).catch(() => undefined),
		new Promise<void>((resolve) => {
			timer = setTimeout(resolve, input.waitMs ?? SAVE_WAIT_MS);
		}),
	]);
	if (timer) clearTimeout(timer);
	// Whichever flush sent it, the token is kept under the client id.
	const undo = undoFor(clientId);
	if (undo) return { status: "synced", undo };
	const entry = (await outbox.all()).find((e) => e.clientId === clientId);
	// Gone from the outbox with no token: the server had it already.
	if (!entry) return { status: "synced", undo: null };
	return entry.state === "conflict"
		? { status: "parked", reason: entry.lastError ?? "refused" }
		: { status: "queued" };
}

export type UndoResult = "undone" | "failed" | "busy";

/**
 * Whether no later entry, waiting or acked, is about the same row. A write is
 * undone only while it is the last for its row: an undo under a later write
 * would take back more than the person asked for. An entry the lists no longer
 * hold (a pull retired it) is judged by the row the sender noted: any entry
 * still about that row, or no known row, refuses. Fail closed.
 */
async function isLastForTarget(
	outbox: Outbox,
	clientId: string,
	target: string | undefined,
	entity: string | undefined,
): Promise<boolean> {
	const { open, acked } = await outbox.snapshot();
	const all = [...open, ...acked];
	const entry = all.find((e) => e.clientId === clientId);
	// Every movement of a book shares one target, so "last for the target" says
	// nothing about one: the engine's discard check (the caller's `refuse`) and
	// the server's own rules decide, and nothing here may answer for them.
	if ((entry?.entity ?? entity) === BUDGET_ENTITY) return true;
	// An envelope's edits share one lane: which of them may be taken back, and
	// the answer when one may not (undo the newer edit first), is the caller's
	// `refuse` (undoEnvelopeEditOnDevice), which needs a word of its own.
	if (isEnvelopeEntry({ entity: entry?.entity ?? entity ?? "" })) return true;
	if (!entry) {
		return (
			target !== undefined && targetsWithEntries(all, [target]).length === 0
		);
	}
	return !all.some(
		(e) => e.targetId === entry.targetId && (e.seq ?? 0) > (entry.seq ?? 0),
	);
}

/**
 * Where to send the undo of a write the server has: the token the sender kept
 * in memory, or for a budget movement or an envelope edit (whose undo routes
 * need no token, only the id) the acked entry the outbox still holds, so a
 * restart or the 50th later write does not lose it. Gone from both (a pull
 * retired the acked entry): undefined, and the undo answers "failed".
 */
async function undoRefOf(
	outbox: Outbox,
	clientId: string,
): Promise<UndoRef | undefined> {
	const known = undoFor(clientId);
	if (known) return known;
	const acked = (await outbox.acked()).find(
		(e) => e.clientId === clientId && (isBudgetEntry(e) || isEnvelopeEntry(e)),
	);
	if (!acked) return undefined;
	if (isEnvelopeEntry(acked)) {
		const envelopeId = envelopeLaneOf(acked.targetId);
		return envelopeId && isEntryEntity(acked.entity)
			? {
					entity: acked.entity,
					token: "",
					target: acked.targetId,
					kind: acked.kind,
					envelope: { envelopeId, changeId: acked.clientId },
				}
			: undefined;
	}
	return {
		entity: "budget",
		token: "",
		target: acked.targetId,
		movement: budgetTargetOf(acked),
	};
}

/**
 * Takes a saved write back, and only after any send of it has ended.
 * - The server has it (a token is kept): the server's undo.
 * - It never left the phone (no send ever began): removed from the outbox.
 * - It may be on the server (a send began and its answer is missing): send it
 *   again with the same key, which replays the first answer and its token,
 *   then undo through the server. Never delete what the server may hold: only
 *   a 400, 403, 404 or 422 on the resend proves it was never stored, and a
 *   422 that says the key holds another request proves nothing.
 * Under the dev flag an undo uses a new key per generation, and is refused
 * (no request) while a later write is about the same row.
 * "failed" means it could not be taken back now (offline); it stays queued.
 */
export function undoSaved(input: {
	outbox: Outbox;
	api: RetrospendClient;
	clientId: string;
	/** Where the write went: `transportFor(api)`. */
	transport: Transport;
	/**
	 * Asked inside the queue, before anything is sent or removed: true refuses
	 * the undo ("failed", no request, nothing changed). A write the phone holds
	 * that depends on this one (a category an expense is filed under).
	 */
	refuse?: () => Promise<boolean>;
}): Promise<UndoResult> {
	const { outbox, api, clientId, transport } = input;
	return exclusive(outbox, async () => {
		const writes = deviceWrites(api);
		try {
			if (
				writes &&
				!(await isLastForTarget(
					outbox,
					clientId,
					undoFor(clientId)?.target,
					undoFor(clientId)?.entity,
				))
			)
				return "failed";
			if (await input.refuse?.()) return "failed";
			// Raised and stored before the request leaves.
			const generation = () =>
				writes ? outbox.nextUndoGeneration(clientId) : undefined;
			const undoNow = async (token: UndoRef) => {
				await transport.undo(token, undoKey(clientId, await generation()));
				releaseSent(clientId);
				await outbox.undone(clientId);
				await writes?.refresh().catch(() => undefined);
				return "undone" as const;
			};
			const known = await undoRefOf(outbox, clientId);
			if (known) return await undoNow(known);
			const entry = (await outbox.all()).find((e) => e.clientId === clientId);
			// Gone with no token: it was sent in an earlier session.
			if (!entry) return "failed";
			if (entry.attempts === 0) {
				await outbox.discard(clientId);
				await writes?.refresh().catch(() => undefined);
				return "undone";
			}
			await outbox.markSending(clientId);
			const sent = await createEntrySender(transport, {
				gate: serverGate(api),
				keepSealed: (id, bytes) => outbox.seal(id, bytes),
			})(entry);
			if (sent.status === "retry") {
				await outbox.markFailed(clientId, sent.reason, sent.kind);
				return "failed";
			}
			// Not yet, so this send did not land: nothing to undo.
			if (sent.status === "later") {
				await outbox.discard(clientId);
				await writes?.refresh().catch(() => undefined);
				return "undone";
			}
			// The server has the period already (a poster's plan met a template
			// that moved): no token to undo with, and the entry is not a Sync issue.
			if (sent.status === "retired") {
				await outbox.dropRetired(clientId);
				return "failed";
			}
			if (sent.status === "conflict") {
				// Refused outright: the server never held it, nothing to undo.
				if (notStored(sent)) {
					await outbox.discard(clientId);
					await writes?.refresh().catch(() => undefined);
					return "undone";
				}
				// Any other answer (a replay it can not give back, a key held by
				// another request, a 5xx) does not say it is not there. Keep it
				// parked, where Couldn't sync shows it.
				await outbox.markConflict(clientId, sent.reason);
				return "failed";
			}
			await outbox.markSent(clientId);
			const token = undoFor(clientId);
			// No token means the server held it already and answered without one.
			if (!token) return "failed";
			return await undoNow(token);
		} catch (error) {
			return failureOf(error) === "busy" ? "busy" : "failed";
		}
	});
}

export type QueuedChange =
	| { status: "queued"; clientId: string }
	/** The row's last entry is parked: Couldn't sync resolves it first, and nothing stacks on it. */
	| { status: "parked" }
	/** Neither the screen nor the device's copy has a version of the row: refused, never guessed. */
	| { status: "unreadable" };

/**
 * What stands in the way of a new write to a row, from every entry in the
 * outbox: a parked entry blocks (it has begun a send too, and waiting never
 * clears it), and otherwise the new write chains behind the last entry for
 * the row with `{ after }` and takes the version its answer names (a resend of
 * that entry replays its first answer under the same key). Nothing answers
 * busy: every caller and every flush runs inside `exclusive`, so no send is in
 * flight while this is read; an entry still marked `sending` is a crash
 * leftover, and is treated like one whose send failed, so a row is never
 * blocked offline by it. The one owner of the rule, for every queued write to
 * an existing row (an expense edit or delete, a recurring confirm or skip, a
 * category or account write).
 */
export function chainGate(
	entries: readonly OutboxEntry[],
	targetId: string,
): { status: "parked" } | { status: "open"; earlier: OutboxEntry | undefined } {
	const forRow = entries.filter((e) => e.targetId === targetId);
	if (forRow.some((e) => e.state === "conflict")) return { status: "parked" };
	return { status: "open", earlier: forRow.at(-1) };
}

/**
 * The version a queued write is based on: the entry it chains behind, or the
 * row's version as read. Null with neither: an entry with no stamp would
 * overwrite unchecked, so it is never queued.
 */
export function chainBase(
	earlier: OutboxEntry | undefined,
	version: string | null,
): BaseVersion | null {
	if (earlier) return { after: earlier.clientId };
	return version;
}

/**
 * Queues an edit or a delete of a saved expense, under the dev flag. The
 * device books it over the writes still waiting; the entry is chained after
 * the last waiting entry for the row, or based on `opened`, the `updatedAt`
 * of the row as the screen read it. The screen's version wins; when the screen
 * read none (offline), the booking's `base` stands in, which is the version
 * the device last pulled for the row. With neither it is "unreadable": an
 * entry sent with no `expectedUpdatedAt` would overwrite or delete unchecked.
 * An edit the device could not book is unreadable too: the names of the fields
 * it changed are known only from the booking.
 * A flush sends it; until then Undo takes it back out of the outbox.
 */
export function queueExpenseChange(input: {
	outbox: Outbox;
	writes: DeviceWrites;
	/** The row's `updatedAt` as the screen opened it; null when it was not read. */
	opened: string | null;
	change:
		| { kind: "update"; body: Record<string, unknown> }
		| { kind: "delete"; id: string };
}): Promise<QueuedChange> {
	const { outbox, writes, change, opened } = input;
	const targetId =
		change.kind === "delete" ? change.id : String(change.body.id);
	const op: WriteOp =
		change.kind === "delete"
			? { kind: "delete", id: targetId }
			: { kind: "update", body: change.body as unknown as WriteBody };
	return exclusive(outbox, async () => {
		const gate = chainGate(await outbox.all(), targetId);
		if (gate.status !== "open") return { status: gate.status };
		const booked = await writes.book(op);
		// Which fields this phone changed comes from the booking alone. Without it
		// a later re-base could not tell an edit from no edit: never queued blind.
		if (change.kind === "update" && !booked) return { status: "unreadable" };
		const base = chainBase(gate.earlier, opened ?? booked?.base ?? null);
		if (!base) return { status: "unreadable" };
		const clientId = newClientId();
		const chain =
			change.kind === "update"
				? await chainOnFor(outbox, writes, booked, change.body.categoryId)
				: {};
		await outbox.enqueue({
			clientId,
			entity: "expenses",
			kind: change.kind,
			targetId,
			baseVersion: base,
			payload: change.kind === "delete" ? { id: targetId } : change.body,
			...chain,
			...(booked ? { device: deviceOf(booked) } : {}),
		});
		await writes.refresh().catch(() => undefined);
		return { status: "queued", clientId };
	});
}

/** Puts a parked entry back in line, alone on the outbox like a flush: never between a flush's read and its park. */
export function requeueEntry(outbox: Outbox, clientId: string): Promise<void> {
	return exclusive(outbox, () => outbox.requeue(clientId));
}
