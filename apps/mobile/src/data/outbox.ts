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
	PARKED_STAMP,
	stampedBy,
	UNWRITABLE,
	UNWRITABLE_SENT,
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
	/** Puts it last in line. `instead` names an entry that is discarded in the same step. */
	enqueue(entry: NewOutboxEntry, instead?: string): Promise<OutboxEntry>;
	/** Entries still to send, oldest first, with the ones that cannot be read (see `all`). */
	pending(): Promise<OutboxEntry[]>;
	/**
	 * Everything, for the "waiting to sync" count and a future conflict UI. An
	 * entry whose value cannot be read is in the list as `unreadableEntry`, and
	 * one whose row could not be written has the error `UNWRITABLE`, or
	 * `UNWRITABLE_SENT` when the server may have it.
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
	 * The same entry with another body. Entries chained after it were written
	 * over the old body, so they park. Null when it is gone.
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
	/**
	 * Sign out: the acked list goes, and so do the undo generations and the
	 * sequence of a queue left empty. `unsent`: whether the person agreed to
	 * lose what the server does not have.
	 */
	clear(unsent: "keep" | "drop"): Promise<void>;
}

const SEQ_WIDTH = 10;
const DISCARDED = "discarded:";
export const ACKED_MAX = 200;
export const ACKED_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const backInLine: Partial<OutboxEntry> = {
	state: "pending",
	lastError: null,
	serverErrors: 0,
};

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
	const serial = <T>(task: () => Promise<T>): Promise<T> => {
		const next = queue.then(task);
		queue = next.catch(() => undefined);
		return next;
	};
	// Keys of entries whose row cannot be written: found out by trying, so a new run tries again.
	const stuck = new Set<string>();

	const seqOf = (key: string, from: string) =>
		Number(key.slice(from.length, from.length + SEQ_WIDTH));
	const keyAt = (from: string, seq: number, clientId: string) =>
		`${from}${String(seq).padStart(SEQ_WIDTH, "0")}:${clientId}`;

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

	/** The keys of a list, without the ones discarded in place (see `save`). */
	async function keysOf(from: string): Promise<string[]> {
		const gone = new Set(await store.keys(`${DISCARDED}${from}`));
		return (await store.keys(from)).filter((k) => !gone.has(DISCARDED + k));
	}

	/**
	 * Writes one change to the queue: all of it or nothing. A row on a damaged
	 * page cannot be deleted, so a mark keeps it off the lists. One that cannot
	 * be written is listed as such from then on (`own` when the store cannot tell
	 * which): it is left out when it is `spare`, and otherwise nothing changes.
	 */
	async function save(
		changes: Map<string, string | null>,
		own: string,
		spare: (key: string) => boolean = () => false,
	): Promise<void> {
		for (;;) {
			try {
				await store.commit(changes);
				for (const key of changes.keys()) stuck.delete(key);
				return;
			} catch (error) {
				if (!(error instanceof ValueDamaged)) throw error;
				const at = error.key ?? own;
				if (changes.get(at) === null) changes.set(DISCARDED + at, "1");
				else {
					stuck.add(at.startsWith(prefix) ? at : own);
					if (!spare(at)) throw error;
				}
				if (!changes.delete(at)) throw error;
			}
		}
	}

	const removed = (keys: readonly string[]) =>
		new Map<string, string | null>(keys.map((key) => [key, null]));

	/** The last sequence given out: a count that is damaged, or behind, is found again from the entries, so a new one never lands before them. */
	async function lastSeq(): Promise<number> {
		const count = await store.get(seqKey).catch((error) => {
			if (error instanceof ValueDamaged) return null;
			throw error;
		});
		let last = Number(count ?? "0");
		for (const from of [prefix, ackedPrefix])
			for (const key of await store.keys(from))
				last = Math.max(last, seqOf(key, from));
		return last;
	}

	/**
	 * The queue, to change in one step: `patch` and `drop` note what changes and
	 * `commit` writes it. An entry that cannot be read is in it as the lists show
	 * it, never patched: what cannot be read is never written over.
	 */
	async function draft() {
		const rows = new Map<string, OutboxEntry>();
		for (const key of await keysOf(prefix)) {
			const seq = seqOf(key, prefix);
			const entry = await decoded(key, seq);
			if (entry)
				rows.set(
					key,
					entry === "unreadable"
						? unreadableEntry(key.slice(prefix.length + SEQ_WIDTH + 1), seq)
						: entry,
				);
		}
		const changes = new Map<string, string | null>();
		/** Keys the change stands without: a damaged row must not hold back the entry it waits for. */
		const spare = new Set<string>();
		const put = (key: string, entry: OutboxEntry) => {
			rows.set(key, entry);
			changes.set(key, encodeEntry(entry));
		};
		const patch = (
			which: (entry: OutboxEntry) => boolean,
			change: (entry: OutboxEntry) => Partial<OutboxEntry>,
		): string[] => {
			const hit = [...rows].filter(([, e]) => !isUnreadable(e) && which(e));
			for (const [key, entry] of hit) put(key, { ...entry, ...change(entry) });
			return hit.map(([key]) => key);
		};
		return {
			rows,
			changes,
			put,
			patch,
			spare,
			patchWaiting(...args: Parameters<typeof patch>) {
				for (const key of patch(...args)) spare.add(key);
			},
			drop(key: string) {
				rows.delete(key);
				changes.set(key, null);
			},
			find: (clientId: string) =>
				[...rows].find(([, e]) => e.clientId === clientId),
			commit: (own: string) => save(changes, own, (key) => spare.has(key)),
		};
	}
	type Draft = Awaited<ReturnType<typeof draft>>;

	// An older build changed the queue one row at a time: what it left half done is finished once a run.
	let recovered = false;
	async function open(): Promise<Draft> {
		if (!recovered) {
			await finishOldSteps(await draft());
			recovered = true;
		}
		return draft();
	}

	/** Changes one entry, and with it what `also` patches. Nothing when it is gone or cannot be read. */
	const update = (
		clientId: string,
		change: (entry: OutboxEntry) => Partial<OutboxEntry>,
		also?: (queue: Draft) => void,
	) =>
		serial(async () => {
			const queue = await open();
			const [key] = queue.patch((e) => e.clientId === clientId, change);
			if (!key) return;
			also?.(queue);
			await queue.commit(key);
		});

	/** The entries as the lists show them. */
	const load = async (): Promise<OutboxEntry[]> =>
		[...(await open()).rows].map(([key, entry]) =>
			stuck.has(key) && !isUnreadable(entry)
				? {
						...entry,
						// Parked is an answer; anything else may have been sent and taken.
						lastError:
							entry.attempts > 0 && entry.state !== "conflict"
								? UNWRITABLE_SENT
								: UNWRITABLE,
					}
				: entry,
		);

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

	/** Takes entries off the acked list in one step. */
	async function unlist(entries: readonly AckedEntry[]) {
		const keys = entries.map((e) => keyAt(ackedPrefix, e.seq ?? 0, e.clientId));
		await save(removed(keys), keys[0] ?? "");
		for (const { clientId } of entries) ackPulls.delete(clientId);
	}

	/** Past 7 days, or past the newest 200, leaves the list as `expired`. */
	async function prune(): Promise<AckedEntry[]> {
		const list = await loadAcked();
		const oldest = now().getTime() - ACKED_MAX_AGE_MS;
		const young = list.filter((e) => Date.parse(e.ackedAt) >= oldest);
		const kept = young.slice(-ACKED_MAX);
		const expired = list.filter((e) => !kept.includes(e));
		await unlist(expired);
		left.push(...expired.map((entry) => ({ entry, code: "expired" as const })));
		return kept;
	}

	async function settle(clientId: string, answer: Ack = {}) {
		const queue = await open();
		const [key, entry] = queue.find(clientId) ?? [];
		if (!key || !entry || isUnreadable(entry)) return;
		const version = answer.version;
		queue.patchWaiting(
			(e) => isChainedTo(e, clientId),
			(dep) =>
				typeof version === "string"
					? stampedBy(dep, entry, version)
					: chainLost,
		);
		const booked = entry.device && !entry.device.unbooked ? entry.device : null;
		if (booked) {
			// The sealed request has done its work once the server answered.
			const { sealed: _sealed, ...kept } = entry;
			// A row the server did not write is no row to hold the pull to.
			const gone = new Set(answer.unwritten ?? []);
			const record = {
				...kept,
				device: {
					...booked,
					changes: booked.changes.filter((c) => !gone.has(c.id)),
				},
				ack: {
					version: version ?? null,
					...(answer.expenseVersion !== undefined
						? { expenseVersion: answer.expenseVersion }
						: {}),
				},
				ackedAt: now().toISOString(),
			};
			queue.changes.set(
				`${ackedPrefix}${key.slice(prefix.length)}`,
				encodeEntry(record as OutboxEntry),
			);
		}
		queue.drop(key);
		await queue.commit(key);
		if (booked) ackPulls.set(clientId, answer.pull ?? Number.POSITIVE_INFINITY);
	}

	/** Takes an entry out of line: what was chained after it rests on its own base, or parks when it has none. */
	function takeOut(queue: Draft, key: string, entry: OutboxEntry) {
		const base = entry.baseVersion;
		queue.patchWaiting(
			(e) => isChainedTo(e, entry.clientId),
			() => (base === null ? chainLost : { baseVersion: base }),
		);
		// What waited for it can never go: the category it names is not coming.
		queue.patchWaiting(
			(e) => waitsFor(e, entry.clientId),
			() => chainLost,
		);
		queue.drop(key);
	}

	async function discard(clientId: string) {
		const queue = await open();
		const [key, entry] = queue.find(clientId) ?? [];
		if (!key || !entry) return;
		takeOut(queue, key, entry);
		await queue.commit(key);
	}

	async function dropRetired(clientId: string) {
		const queue = await open();
		const [key, entry] = queue.find(clientId) ?? [];
		if (!key || !entry || isUnreadable(entry)) return;
		// Oldest first: each one's dependents re-point to its own base, and the
		// retired entry's then carries them the rest of the way.
		if (originOf(entry) === "poster")
			for (const [later] of [...queue.rows]) {
				const e = queue.rows.get(later);
				if (
					e?.targetId === entry.targetId &&
					originOf(e) === "poster" &&
					(e.seq ?? 0) > (entry.seq ?? 0)
				)
					takeOut(queue, later, e);
			}
		takeOut(queue, key, entry);
		await queue.commit(key);
	}

	async function rewrite(input: NewOutboxEntry) {
		const queue = await open();
		const [key, old] = queue.find(input.clientId) ?? [];
		if (!key || !old || isUnreadable(old)) return null;
		const entry = fresh(input);
		queue.put(key, entry);
		// Not `patchWaiting`: an edit of the old body must never follow the new one.
		queue.patch(
			(e) => isChainedTo(e, input.clientId),
			() => chainLost,
		);
		await queue.commit(key);
		return entry;
	}

	async function replace(clientId: string, input: NewOutboxEntry) {
		// Every re-base is a new write under a new key: the old key is the replaced entry's.
		if (input.clientId === clientId)
			throw new Error("A replacement needs a new clientId");
		const queue = await open();
		const [key, old] = queue.find(clientId) ?? [];
		if (!key || !old || isUnreadable(old)) return null;
		// The replacement waits for what the old entry waited for, unless it says otherwise.
		const entry = fresh({
			...input,
			...(input.chainOn === undefined && old.chainOn
				? { chainOn: old.chainOn }
				: {}),
		});
		takeOver(queue, key, old, input.clientId);
		const next = keyAt(prefix, seqOf(key, prefix), input.clientId);
		queue.put(next, entry);
		await queue.commit(next);
		return entry;
	}

	/**
	 * `by` takes the place of `old`. It rests on a newer version than the entries
	 * after it were written for, so none of them may follow it: each later entry
	 * for the row is parked as a conflict, never sent and never given a stamp, and
	 * is re-based on its own. Its chain reference stays as it was.
	 */
	function takeOver(queue: Draft, key: string, old: OutboxEntry, by: string) {
		queue.drop(key);
		// What waited for the old entry waits for its replacement, and goes back
		// in line if it was parked with it.
		queue.patch(
			(e) => waitsFor(e, old.clientId),
			(waiting) => ({
				chainOn: waiting.chainOn?.map((id) => (id === old.clientId ? by : id)),
				...(parkedWithCategory(waiting) ? backInLine : {}),
			}),
		);
		queue.patch(
			(e) => e.targetId === old.targetId && (e.seq ?? 0) > (old.seq ?? 0),
			() => ({ state: "conflict", lastError: PARKED_STAMP }),
		);
	}

	/**
	 * Builds before the queue was changed in one step parked an entry as
	 * "discarding" or "replaced:<id>" first. A discard is finished, and so is a
	 * replace whose new entry was written. Without it nobody can tell whether the
	 * new entry was sent and is gone, so the old one is not sent by itself: it
	 * stays in Couldn't sync, where the person can send or discard it.
	 */
	async function finishOldSteps(queue: Draft) {
		const acked = await loadAcked();
		for (const [key, entry] of [...queue.rows]) {
			if (entry.state !== "conflict") continue;
			const [step, by] = entry.lastError?.split(/:(.*)/) ?? [];
			if (step === "discarding") takeOut(queue, key, entry);
			if (
				step === "replaced" &&
				by &&
				[...queue.rows.values(), ...acked].some(
					(e) => e.clientId === by && !isUnreadable(e),
				)
			)
				takeOver(queue, key, entry, by);
		}
		// The step itself was taken long ago: a damaged row keeps it from nothing.
		await save(queue.changes, "", () => true);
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
		enqueue: (input, instead) =>
			serial(async () => {
				const entry = fresh(input);
				const queue = await open();
				const [old, taken] = (instead && queue.find(instead)) || [];
				if (old && taken) takeOut(queue, old, taken);
				const seq = (await lastSeq()) + 1;
				queue.changes.set(seqKey, String(seq));
				// A count that cannot be written is found from the entries each time.
				queue.spare.add(seqKey);
				const key = keyAt(prefix, seq, input.clientId);
				queue.put(key, entry);
				await queue.commit(key);
				return { ...entry, seq };
			}),
		all: () => serial(load),
		pending: () =>
			serial(async () =>
				(await load()).filter((e) => e.state !== "conflict" || isUnreadable(e)),
			),
		markSending: (clientId) =>
			update(clientId, (e) => ({ state: "sending", attempts: e.attempts + 1 })),
		markSent: (clientId, answer) => serial(() => settle(clientId, answer)),
		seal: (clientId, bytes) => update(clientId, () => ({ sealed: bytes })),
		markFailed: (clientId, error, kind = "network") =>
			update(clientId, (e) => ({
				state: "failed",
				lastError: error,
				networkFailures: e.networkFailures + (kind === "network" ? 1 : 0),
				serverErrors: e.serverErrors + (kind === "server" ? 1 : 0),
			})),
		markConflict: (clientId, error, detail) =>
			update(
				clientId,
				() => ({
					state: "conflict",
					lastError: error,
					// Only what this answer said: an earlier park's figure is never kept.
					availableMinor: detail?.availableMinor,
				}),
				// What waits for it parks with it (never one already parked: its own reason stands).
				(queue) =>
					queue.patchWaiting(
						(e) => waitsFor(e, clientId) && e.state !== "conflict",
						() => ({ state: "conflict", lastError: PARKED_CATEGORY }),
					),
			),
		requeue: (clientId) =>
			update(
				clientId,
				() => ({ ...backInLine, availableMinor: undefined }),
				// What parked with it goes back in line; the flush parks it again if this one is.
				(queue) =>
					queue.patchWaiting(
						(e) => waitsFor(e, clientId) && parkedWithCategory(e),
						() => backInLine,
					),
			),
		discard: (clientId) => serial(() => discard(clientId)),
		dropRetired: (clientId) => serial(() => dropRetired(clientId)),
		markLater: (clientId) =>
			update(clientId, (e) => ({
				state: "pending",
				lastError: null,
				attempts: Math.max(0, e.attempts - 1),
			})),
		replace: (clientId, input) => serial(() => replace(clientId, input)),
		rewrite: (input) => serial(() => rewrite(input)),
		snapshot: () =>
			serial(async () => ({ open: await load(), acked: await prune() })),
		acked: () => serial(prune),
		retire: (clientIds) =>
			serial(async () =>
				unlist(
					(await loadAcked()).filter((e) => clientIds.includes(e.clientId)),
				),
			),
		undone: (clientId) =>
			serial(async () => {
				const entry = (await loadAcked()).find((e) => e.clientId === clientId);
				if (!entry) return;
				await unlist([entry]);
				left.push({ entry, code: "undone" });
			}),
		takeLeft: () => left.splice(0),
		nextUndoGeneration: (clientId) =>
			serial(async () => {
				const key = `${undoPrefix}${clientId}`;
				const n = Number((await store.get(key)) ?? "0") + 1;
				await store.set(key, String(n));
				return n;
			}),
		clear: (unsent) =>
			serial(async () => {
				const waiting = await keysOf(prefix);
				const keys = await keysOf(ackedPrefix);
				if (unsent === "drop" || waiting.length === 0)
					keys.push(seqKey, ...waiting, ...(await keysOf(undoPrefix)));
				await save(removed(keys), seqKey);
				ackPulls.clear();
				left.length = 0;
			}),
	};
}
