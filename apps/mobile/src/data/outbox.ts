import type { PendingChange } from "@retrospend/engine/device";
import {
	assertStamped,
	chainLost,
	decodeEntry,
	encodeEntry,
	isChainedTo,
	isUnreadable,
	originOf,
	PARKED_CATEGORY,
	PARKED_DISCARDING,
	PARKED_STAMP,
	parkedReplacedBy,
	replacementOf,
	stampedBy,
	UNWRITABLE,
	unreadableEntry,
	waitsFor,
	withoutDeviceText,
} from "./outbox-chain";
import { type KeyValueStore, ValueDamaged } from "./store";

// Writes made on the phone wait here until the server has them. Every entry
// carries the client id (also the idempotency key) and the version the edit
// was based on, so a later sync can tell a clean write from a conflict. A
// conflicting entry is parked, never dropped.
//
// A write the device booked (`device`) is kept after its ack in a second
// list, so the overlay and the write compare can still see it until a pull
// brings the server's row. Both lists live in the one store, in one order.

/**
 * `confirm` and `skip` are a recurring template's: their `targetId` is the
 * template, so the hold rule orders every write to one template. `close`,
 * `reopen`, `balance` and `rateType` are an account's, with `create` and
 * `update`: their `targetId` is the account. `assign`, `move` and `cover` are
 * a budget movement's: they have no version, and every one shares the
 * `targetId` `budget:<bookId>`, so they send in order. An envelope's set-target
 * (entity `envelopeTarget`) and rename or regroup (`envelopeUpdate`) are an
 * `update` whose `targetId` is the envelope's lane (`envelope:<id>`): they send
 * in order, each on the version the one before answered.
 */
export type OutboxKind =
	| "create"
	| "update"
	| "delete"
	| "confirm"
	| "skip"
	| "close"
	| "reopen"
	| "balance"
	| "rateType"
	| "assign"
	| "move"
	| "cover";
/** `poster` entries were planned by the phone, not typed by a person. */
export type OutboxOrigin = "user" | "poster";
/**
 * pending: never tried. sending: a send began (kept after a crash, so a write
 * that may have reached the server is never mistaken for one that did not).
 * failed: the last try did not get through. conflict: parked, never retried.
 */
export type OutboxState = "pending" | "sending" | "failed" | "conflict";

/**
 * The row's `updatedAt` an edit was based on; null for a create. For an
 * account, a category or an envelope, its version as text. `{ after }` names an earlier entry for the
 * same row that has not been acked: its version is written in when it is.
 */
export type BaseVersion = string | null | { after: string };

/**
 * What the device booked for an entry: each row it changed, before and after,
 * without a title, description or location (the payload has the text), and
 * the names of the fields the person changed. `unbooked` means the device had
 * no rate: the server books it and there are no rows.
 */
export interface DeviceBooking {
	/** Epoch ms the device booked it. */
	bookedAt: number;
	changes: readonly PendingChange[];
	changed: readonly string[];
	unbooked?: "no_rate";
}

export interface OutboxEntry {
	/** Also the Idempotency-Key and, for a create, the new row's id. */
	clientId: string;
	/** The server's entity name, for example "expenses". */
	entity: string;
	kind: OutboxKind;
	/** The row id the write is about (equals clientId for a create). */
	targetId: string;
	baseVersion: BaseVersion;
	/**
	 * The entries (client ids, oldest first) this write waits for because it
	 * names a category the server has not been told of: a category create or
	 * edit still in the outbox. It is not sent before they are, and it parks
	 * with them. Another link than `baseVersion`: it crosses rows and carries no
	 * version. Left out when the write names no such category.
	 */
	chainOn?: readonly string[];
	/** Plain JSON for the API call. User text stays opaque (owner rule 11). */
	payload: unknown;
	/** The device's own booking of it; never any text. */
	device?: DeviceBooking;
	/** Left out means `user`. A poster entry always has a stamp (never a null base). */
	origin?: OutboxOrigin;
	createdAt: string;
	/** Sends begun, counted before the request leaves: 0 means it never left. */
	attempts: number;
	/** Tries that never got an answer (offline, timeout). Not held against the write. */
	networkFailures: number;
	/** Tries the server answered with a 5xx. */
	serverErrors: number;
	state: OutboxState;
	lastError: string | null;
	/**
	 * A budget movement refused for its cap: what the source envelope held when
	 * the server said so (minor units of the book's currency), for the Sync
	 * issues row. Set when the entry is parked, cleared when it goes back in line.
	 */
	availableMinor?: number;
	/**
	 * The sealed request a vault transport built at the first send (K9), kept so
	 * a retry resends the same bytes under the same key. Ciphertext only: never
	 * a title, a note or the plaintext it was sealed from.
	 */
	sealed?: string;
	/** Its place in the order, read from the store: never written. */
	seq?: number;
}

/** A write the server took, kept until a pull shows its row. */
export interface AckedEntry extends OutboxEntry {
	ack: {
		/** The `updatedAt` the answer named for the row; null for a delete. */
		version: string | null;
		/** The `updatedAt` of the expense a recurring confirm booked; absent from an older server. */
		expenseVersion?: string;
		/** The device engine's pulls begun at the ack, 0 for one read from disk. */
		pull: number;
	};
	ackedAt: string;
}

export type NewOutboxEntry = Pick<
	OutboxEntry,
	"clientId" | "entity" | "kind" | "targetId" | "baseVersion" | "payload"
> &
	Partial<
		Pick<OutboxEntry, "device" | "sealed" | "attempts" | "origin" | "chainOn">
	>;

export interface Ack {
	/** The `updatedAt` from the answer; null for a delete, absent when it named none. */
	version?: string | null;
	/**
	 * `DeviceEngine.pullsBegun` as the answer arrived. Left out, it is unknown
	 * and the acked entry fails closed: no pull of this run retires it (a
	 * restart reads it as 0, as designed).
	 */
	pull?: number;
	/** The booked expense's `updatedAt` from a recurring confirm's answer, when it named one. */
	expenseVersion?: string;
	/** Row ids of the entry's booking that the server did not write: they leave the acked entry's rows. */
	unwritten?: readonly string[];
}

export interface Outbox {
	/**
	 * The account this outbox belongs to (server and account id). Two outboxes
	 * of one scope read and write the same entries, so the queue's one lock is
	 * keyed by this, never by the object.
	 */
	readonly scope: string;
	enqueue(entry: NewOutboxEntry): Promise<OutboxEntry>;
	/** Entries still to send, oldest first, with the ones that cannot be read (see `all`). */
	pending(): Promise<OutboxEntry[]>;
	/**
	 * Everything, for the "waiting to sync" count and a future conflict UI. An
	 * entry whose value cannot be read is in the list as `unreadableEntry`, and
	 * one whose row could not be written has the error `UNWRITABLE`.
	 */
	all(): Promise<OutboxEntry[]>;
	/** A send is about to leave: counted first, so a crash leaves the trace. */
	markSending(clientId: string): Promise<void>;
	/**
	 * The server took it. Alone in one step: the entries chained after it take
	 * its version, a device-booked entry moves to the acked list, and the entry
	 * leaves the outbox. An entry chained after it with no version to take
	 * (a delete, or an answer that named none) is parked as chain_lost.
	 */
	markSent(clientId: string, ack?: Ack): Promise<void>;
	/**
	 * The server already has this write, or it was planned over a template that
	 * moved: the entry leaves with no ack and no Sync issue. Entries chained
	 * after it rest on its own base, except that a poster entry takes the
	 * poster entries after it for the same template along (the next run plans
	 * them again).
	 */
	dropRetired(clientId: string): Promise<void>;
	/**
	 * The server said not yet: the entry goes back to waiting, with no error
	 * and nothing counted against it. That answer proves this send did not
	 * land, so the send is not counted as begun either: an entry the queue
	 * reads as "may be on the server" (a busy answer, an undo resend) is not
	 * one the server refused.
	 */
	markLater(clientId: string): Promise<void>;
	/** Keeps the sealed request of an entry before its request leaves (see `OutboxEntry.sealed`). */
	seal(clientId: string, bytes: string): Promise<void>;
	/** `network`: no answer. `server`: a 5xx. */
	markFailed(
		clientId: string,
		error: string,
		kind?: "network" | "server",
	): Promise<void>;
	/**
	 * Parks the entry. Every entry that waits for it (`chainOn`) parks with it,
	 * as `category_parked`, and goes back in line when this one does.
	 */
	markConflict(
		clientId: string,
		error: string,
		detail?: { availableMinor?: number },
	): Promise<void>;
	/**
	 * Removes an entry the person took back before the server had it. Entries
	 * chained after it rest on its own base; with none (a create), they park.
	 * Entries that wait for it across rows (`chainOn`) park as chain_lost.
	 */
	discard(clientId: string): Promise<void>;
	/**
	 * Swaps an entry for a new one in the same place (a re-base). Every later
	 * entry for the same row is parked as `expense_changed`: it was written for
	 * a version the re-base moved past, so it is re-based on its own. Entries
	 * that wait for it across rows (`chainOn`) wait for the new one instead,
	 * and go back in line if they were parked with it.
	 */
	replace(clientId: string, entry: NewOutboxEntry): Promise<OutboxEntry | null>;
	/**
	 * The same entry with another body, in one write: a crash leaves the old
	 * one or the new one, never both and never neither. Entries chained after it
	 * were written over the old body, so they park. Null when it is gone.
	 */
	rewrite(entry: NewOutboxEntry): Promise<OutboxEntry | null>;
	/**
	 * Puts a parked entry back in line, with its server-error count cleared.
	 * What parked with it (`category_parked`) goes back in line too.
	 */
	requeue(clientId: string): Promise<void>;
	/** Both lists in one read, so an entry moving between them is seen once. */
	snapshot(): Promise<{ open: OutboxEntry[]; acked: AckedEntry[] }>;
	/** The acked list, oldest first, without what is past 200 entries or 7 days. */
	acked(): Promise<AckedEntry[]>;
	/** Takes entries out of the acked list: a pull compared them. */
	retire(clientIds: readonly string[]): Promise<void>;
	/** Takes an entry out of the acked list because the person undid it. */
	undone(clientId: string): Promise<void>;
	/** Entries that left the acked list without a pull, once each. */
	takeLeft(): { entry: AckedEntry; code: "undone" | "expired" }[];
	/**
	 * Raises and returns this write's undo generation, written before the undo
	 * request leaves: its key is `${clientId}-undo-${n}`.
	 */
	nextUndoGeneration(clientId: string): Promise<number>;
	/** Sign out: both lists, the sequence and the undo generations. */
	clear(): Promise<void>;
}

const SEQ_WIDTH = 10;
const DISCARDED = "discarded:";
export const ACKED_MAX = 200;
export const ACKED_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export function createOutbox(
	store: KeyValueStore,
	scope: string,
	now: () => Date = () => new Date(),
): Outbox {
	const prefix = `outbox:${scope}:`;
	const ackedPrefix = `acked:${scope}:`;
	const undoPrefix = `undoGen:${scope}:`;
	const seqKey = `outboxSeq:${scope}`;
	// The pull generation of an ack is this run's: a number read from disk
	// belongs to a run whose pulls the engine no longer counts.
	const ackPulls = new Map<string, number>();
	const left: { entry: AckedEntry; code: "undone" | "expired" }[] = [];
	// One operation at a time, so two enqueues never take the same sequence.
	let queue: Promise<unknown> = Promise.resolve();
	// A discard or replace that a crash cut short is finished before the first
	// operation of a run. If that fails the entries stay parked, never sent.
	let recovered = false;
	// Entries whose row cannot be written: found out by trying, so a new run tries again.
	const stuck = new Set<string>();
	/** A step of sending `clientId`; a row that cannot be written is listed as such from then on. */
	const step = <T>(clientId: string, work: () => Promise<T>): Promise<T> =>
		serial(() =>
			work().catch((error) => {
				if (error instanceof ValueDamaged) stuck.add(clientId);
				throw error;
			}),
		);
	const serial = <T>(task: () => Promise<T>): Promise<T> => {
		const next = queue.then(async () => {
			if (!recovered) {
				recovered = true;
				await finishCutShort().catch(() => {
					recovered = false;
				});
			}
			return task();
		}, task);
		queue = next.catch(() => undefined);
		return next;
	};

	const seqOf = (key: string, from: string) =>
		Number(key.slice(from.length, from.length + SEQ_WIDTH));

	async function keyFor(clientId: string): Promise<string | null> {
		const keys = await keysOf(prefix);
		return keys.find((k) => k.endsWith(`:${clientId}`)) ?? null;
	}

	/** Only a damaged value or text that is no entry is unreadable: any other failure is not the entry's, and rejects. */
	async function decoded(key: string, seq: number) {
		const raw = await store.get(key).catch((error) => {
			if (error instanceof ValueDamaged) return "";
			throw error;
		});
		if (raw === null) return null;
		try {
			return decodeEntry(raw, seq);
		} catch {
			return "unreadable";
		}
	}

	/** The keys of a list, without the ones discarded in place (see `remove`). */
	async function keysOf(from: string): Promise<string[]> {
		const gone = new Set(await store.keys(`${DISCARDED}${from}`));
		return (await store.keys(from)).filter((k) => !gone.has(DISCARDED + k));
	}

	/** Takes a key out. A row on a damaged page cannot be deleted, so a mark keeps it off the lists. */
	async function remove(key: string): Promise<void> {
		await store.delete(key).catch((error) => {
			if (!(error instanceof ValueDamaged)) throw error;
			return store.set(DISCARDED + key, "1");
		});
	}

	/** The entry as the lists show it: one that cannot be read must not hide the others. */
	async function listed(key: string): Promise<OutboxEntry | null> {
		const seq = seqOf(key, prefix);
		const entry = await decoded(key, seq);
		return entry === "unreadable"
			? unreadableEntry(key.slice(prefix.length + SEQ_WIDTH + 1), seq)
			: entry;
	}

	/** The entry to change, or null when it is gone or cannot be read: what cannot be read is never written over. */
	async function read(key: string): Promise<OutboxEntry | null> {
		const entry = await listed(key);
		return entry && !isUnreadable(entry) ? entry : null;
	}

	/** The last sequence given out. A damaged count is found again from the entries, so a new one never lands before them. */
	async function lastSeq(): Promise<number> {
		try {
			return Number((await store.get(seqKey)) ?? "0");
		} catch (error) {
			if (!(error instanceof ValueDamaged)) throw error;
			let last = 0;
			for (const from of [prefix, ackedPrefix])
				for (const key of await store.keys(from))
					last = Math.max(last, seqOf(key, from));
			return last;
		}
	}

	async function write(key: string, entry: OutboxEntry) {
		await store.set(key, encodeEntry(entry));
	}

	async function update(
		clientId: string,
		patch: (entry: OutboxEntry) => Partial<OutboxEntry>,
	) {
		const key = await keyFor(clientId);
		const entry = key ? await read(key) : null;
		if (!key || !entry) return;
		await write(key, { ...entry, ...patch(entry) });
	}

	async function load(): Promise<OutboxEntry[]> {
		const entries: OutboxEntry[] = [];
		for (const key of await keysOf(prefix)) {
			const entry = await listed(key);
			if (entry)
				entries.push(
					stuck.has(entry.clientId)
						? { ...entry, lastError: UNWRITABLE }
						: entry,
				);
		}
		return entries;
	}

	/** Gives every entry chained after `clientId` the patch `change` makes, in place. */
	async function forDependents(
		clientId: string,
		change: (dependent: OutboxEntry) => Partial<OutboxEntry>,
	) {
		for (const key of await keysOf(prefix)) {
			const entry = await read(key);
			if (entry && isChainedTo(entry, clientId))
				await write(key, { ...entry, ...change(entry) });
		}
	}

	/** Gives every entry that waits for `clientId` (`chainOn`) the patch `change` makes, in place. */
	async function forWaiting(
		clientId: string,
		change: (waiting: OutboxEntry) => Partial<OutboxEntry>,
	) {
		for (const key of await keysOf(prefix)) {
			const entry = await read(key);
			if (entry && waitsFor(entry, clientId))
				await write(key, { ...entry, ...change(entry) });
		}
	}

	const parkedWithCategory = (e: OutboxEntry) =>
		e.state === "conflict" && e.lastError === PARKED_CATEGORY;

	async function loadAcked(): Promise<AckedEntry[]> {
		const entries: AckedEntry[] = [];
		for (const key of await keysOf(ackedPrefix)) {
			const entry = await decoded(key, seqOf(key, ackedPrefix));
			// The server has this write: one that cannot be read is only missing from the overlay.
			if (!entry || entry === "unreadable") continue;
			const acked = entry as AckedEntry;
			entries.push({
				...acked,
				ack: { ...acked.ack, pull: ackPulls.get(entry.clientId) ?? 0 },
			});
		}
		return entries;
	}

	const ackedKey = (e: AckedEntry) =>
		`${ackedPrefix}${String(e.seq).padStart(SEQ_WIDTH, "0")}:${e.clientId}`;

	async function drop(entry: AckedEntry, code: "undone" | "expired") {
		await remove(ackedKey(entry));
		ackPulls.delete(entry.clientId);
		left.push({ entry, code });
	}

	/** Past 7 days, or past the newest 200, leaves the list as `expired`. */
	async function prune(): Promise<AckedEntry[]> {
		const list = await loadAcked();
		const oldest = now().getTime() - ACKED_MAX_AGE_MS;
		const kept: AckedEntry[] = [];
		for (const entry of list) {
			if (Date.parse(entry.ackedAt) < oldest) await drop(entry, "expired");
			else kept.push(entry);
		}
		for (const entry of kept.splice(0, Math.max(0, kept.length - ACKED_MAX)))
			await drop(entry, "expired");
		return kept;
	}

	async function settle(clientId: string, answer: Ack = {}) {
		const key = await keyFor(clientId);
		const entry = key ? await read(key) : null;
		if (!key || !entry) return;
		const version = answer.version;
		// Dependents first: a crash after this leaves the entry in the outbox,
		// to be sent again under the same key.
		await forDependents(clientId, (dep) =>
			typeof version === "string" ? stampedBy(dep, entry, version) : chainLost,
		);
		if (entry.device && !entry.device.unbooked) {
			ackPulls.set(clientId, answer.pull ?? Number.POSITIVE_INFINITY);
			// The sealed request has done its work once the server answered.
			const { sealed: _sealed, ...kept } = entry;
			// A row the server did not write is no row to hold the pull to.
			const gone = new Set(answer.unwritten ?? []);
			const device =
				gone.size > 0
					? {
							...entry.device,
							changes: entry.device.changes.filter((c) => !gone.has(c.id)),
						}
					: entry.device;
			const record = {
				...kept,
				device,
				ack: {
					version: version ?? null,
					...(answer.expenseVersion !== undefined
						? { expenseVersion: answer.expenseVersion }
						: {}),
				},
				ackedAt: now().toISOString(),
			};
			await store.set(
				`${ackedPrefix}${key.slice(prefix.length)}`,
				encodeEntry(record as OutboxEntry),
			);
		}
		await remove(key);
		await prune();
	}

	async function discard(clientId: string) {
		const key = await keyFor(clientId);
		const entry = key ? await listed(key) : null;
		if (!key || !entry) return;
		if (isUnreadable(entry)) return finishDiscard(key, entry);
		// Unsendable first, then its dependents, then gone: a crash on the way
		// never sends a write the person took back.
		await write(key, {
			...entry,
			state: "conflict",
			lastError: PARKED_DISCARDING,
		}).catch((error) => {
			// A row that cannot be written is not sent either.
			if (!(error instanceof ValueDamaged)) throw error;
		});
		await finishDiscard(key, entry);
	}

	async function finishDiscard(key: string, entry: OutboxEntry) {
		const base = entry.baseVersion;
		await forDependents(entry.clientId, () =>
			base === null ? chainLost : { baseVersion: base },
		);
		// What waited for it can never go: the category it names is not coming.
		await forWaiting(entry.clientId, () => chainLost);
		await remove(key);
	}

	async function dropRetired(clientId: string) {
		const key = await keyFor(clientId);
		const entry = key ? await read(key) : null;
		if (!key || !entry) return;
		if (originOf(entry) === "poster") {
			// Oldest first: each one's dependents re-point to its own base, and
			// the retired entry's discard then carries them the rest of the way.
			const run = (await load())
				.filter(
					(e) =>
						e.targetId === entry.targetId &&
						originOf(e) === "poster" &&
						(e.seq ?? 0) > (entry.seq ?? 0),
				)
				.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
			for (const later of run) await discard(later.clientId);
		}
		await discard(clientId);
	}

	async function rewrite(input: NewOutboxEntry) {
		const key = await keyFor(input.clientId);
		if (!key || !(await read(key))) return null;
		const entry = fresh(input);
		await write(key, entry);
		await forDependents(input.clientId, () => chainLost);
		return entry;
	}

	async function replace(clientId: string, input: NewOutboxEntry) {
		// Every re-base is a new write under a new key: the old key is the
		// replaced entry's, and a crash leaves it to tell the two apart.
		if (input.clientId === clientId)
			throw new Error("A replacement needs a new clientId");
		const key = await keyFor(clientId);
		const old = key ? await read(key) : null;
		if (!key || !old) return null;
		// The replacement waits for what the old entry waited for, unless it says otherwise.
		const entry = fresh({
			...input,
			...(input.chainOn === undefined && old.chainOn
				? { chainOn: old.chainOn }
				: {}),
		});
		const next = `${prefix}${key.slice(prefix.length, prefix.length + SEQ_WIDTH)}:${input.clientId}`;
		// The old entry is parked, the new one written, the dependents moved
		// over and only then the old one deleted: a crash on the way leaves one
		// entry that can be sent, never none and never both.
		await write(key, {
			...old,
			state: "conflict",
			lastError: parkedReplacedBy(input.clientId),
		});
		try {
			await write(next, entry);
		} catch (error) {
			// Nothing took its place: back in line, as it was.
			await write(key, old).catch(() => undefined);
			throw error;
		}
		await finishReplace(key, old.targetId, input.clientId);
		return entry;
	}

	/**
	 * A re-based entry rests on a newer version than the entries after it were
	 * written for, so none of them may follow it: each later entry for the row
	 * is parked as a conflict, never sent and never given a stamp, and is
	 * re-based on its own. Its chain reference stays as it was.
	 */
	async function finishReplace(key: string, target: string, by: string) {
		const slot = seqOf(key, prefix);
		const old = key.slice(key.lastIndexOf(":") + 1);
		// What waited for the old entry waits for its replacement, and goes back
		// in line if it was parked with it.
		await forWaiting(old, (waiting) => ({
			chainOn: waiting.chainOn?.map((id) => (id === old ? by : id)),
			...(parkedWithCategory(waiting)
				? { state: "pending", lastError: null, serverErrors: 0 }
				: {}),
		}));
		for (const other of await keysOf(prefix)) {
			const later = await read(other);
			if (later && later.targetId === target && (later.seq ?? 0) > slot)
				await write(other, {
					...later,
					state: "conflict",
					lastError: PARKED_STAMP,
				});
		}
		await remove(key);
	}

	/** A leftover "discarding" is finished; a leftover "replaced" once its replacement exists. */
	async function finishCutShort() {
		const entries = await load();
		const acked = await loadAcked();
		for (const entry of entries) {
			const key = await keyFor(entry.clientId);
			if (!key) continue;
			if (entry.state === "conflict" && entry.lastError === PARKED_DISCARDING)
				await finishDiscard(key, entry);
			const by = replacementOf(entry);
			if (
				by &&
				[...entries, ...acked].some(
					(e) => e.clientId === by && !isUnreadable(e),
				)
			)
				await finishReplace(key, entry.targetId, by);
		}
	}

	function fresh(input: NewOutboxEntry): OutboxEntry {
		assertStamped(input);
		return {
			...input,
			...(input.device ? { device: withoutDeviceText(input.device) } : {}),
			createdAt: now().toISOString(),
			// Only a put-back entry whose send began brings its count.
			attempts: input.attempts ?? 0,
			networkFailures: 0,
			serverErrors: 0,
			state: "pending",
			lastError: null,
		};
	}

	return {
		scope,
		enqueue: (input) =>
			serial(async () => {
				const entry = fresh(input);
				const seq = (await lastSeq()) + 1;
				// A count that cannot be written is found from the entries each time.
				await store.set(seqKey, String(seq)).catch((error) => {
					if (!(error instanceof ValueDamaged)) throw error;
				});
				const key = `${prefix}${String(seq).padStart(SEQ_WIDTH, "0")}:${input.clientId}`;
				await write(key, entry);
				return { ...entry, seq };
			}),
		all: () => serial(load),
		pending: () =>
			serial(async () =>
				(await load()).filter((e) => e.state !== "conflict" || isUnreadable(e)),
			),
		markSending: (clientId) =>
			step(clientId, () =>
				update(clientId, (e) => ({
					state: "sending",
					attempts: e.attempts + 1,
				})),
			),
		markSent: (clientId, answer) =>
			step(clientId, () => settle(clientId, answer)),
		seal: (clientId, bytes) =>
			serial(() => update(clientId, () => ({ sealed: bytes }))),
		markFailed: (clientId, error, kind = "network") =>
			step(clientId, () =>
				update(clientId, (e) => ({
					state: "failed",
					lastError: error,
					networkFailures: e.networkFailures + (kind === "network" ? 1 : 0),
					serverErrors: e.serverErrors + (kind === "server" ? 1 : 0),
				})),
			),
		markConflict: (clientId, error, detail) =>
			step(clientId, async () => {
				await update(clientId, () => ({
					state: "conflict",
					lastError: error,
					// Only what this answer said: an earlier park's figure is never kept.
					availableMinor: detail?.availableMinor,
				}));
				// What waits for it parks with it (never one already parked: its own reason stands).
				await forWaiting(clientId, (waiting) =>
					waiting.state === "conflict"
						? {}
						: { state: "conflict", lastError: PARKED_CATEGORY },
				);
			}),
		requeue: (clientId) =>
			serial(async () => {
				const key = await keyFor(clientId);
				const entry = key ? await read(key) : null;
				// A write being taken out of line or swapped for another is never put back.
				if (
					!key ||
					!entry ||
					entry.lastError === PARKED_DISCARDING ||
					replacementOf(entry)
				)
					return;
				await write(key, {
					...entry,
					state: "pending",
					lastError: null,
					serverErrors: 0,
					availableMinor: undefined,
				});
				// What parked with it goes back in line; the flush parks it again if this one is.
				await forWaiting(clientId, (waiting) =>
					parkedWithCategory(waiting)
						? { state: "pending", lastError: null, serverErrors: 0 }
						: {},
				);
			}),
		discard: (clientId) => serial(() => discard(clientId)),
		dropRetired: (clientId) => step(clientId, () => dropRetired(clientId)),
		markLater: (clientId) =>
			step(clientId, () =>
				update(clientId, (e) => ({
					state: "pending",
					lastError: null,
					attempts: Math.max(0, e.attempts - 1),
				})),
			),
		replace: (clientId, input) => serial(() => replace(clientId, input)),
		rewrite: (input) => serial(() => rewrite(input)),
		snapshot: () =>
			serial(async () => ({ open: await load(), acked: await prune() })),
		acked: () => serial(prune),
		retire: (clientIds) =>
			serial(async () => {
				for (const entry of await loadAcked()) {
					if (!clientIds.includes(entry.clientId)) continue;
					await remove(ackedKey(entry));
					ackPulls.delete(entry.clientId);
				}
			}),
		undone: (clientId) =>
			serial(async () => {
				const entry = (await loadAcked()).find((e) => e.clientId === clientId);
				if (entry) await drop(entry, "undone");
			}),
		takeLeft: () => left.splice(0),
		nextUndoGeneration: (clientId) =>
			serial(async () => {
				const key = `${undoPrefix}${clientId}`;
				const n = Number((await store.get(key)) ?? "0") + 1;
				await store.set(key, String(n));
				return n;
			}),
		clear: () =>
			serial(async () => {
				for (const from of [prefix, ackedPrefix, undoPrefix])
					for (const key of await keysOf(from)) await remove(key);
				await remove(seqKey);
				ackPulls.clear();
				left.length = 0;
			}),
	};
}
