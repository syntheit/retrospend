import type { RetrospendClient } from "@retrospend/api-client";
import type { CategoryRow } from "@retrospend/engine";
import type {
	AccountOp,
	AccountSeen,
	BookedWrite,
	BulkAnswer,
	BulkBooked,
	BulkOp,
	CategoryOp,
	CategoryRefusalReason,
	CategorySeen,
	DeviceApi,
	EnvelopeAnswer,
	EnvelopeDiscard,
	EnvelopeOp,
	EnvelopeSeen,
	MovementAnswer,
	MovementDiscard,
	MovementOp,
	PosterPlansInput,
	PosterTemplatePlan,
	Rebase,
	ServerPreview,
	TemplateSeen,
	TransferOp,
	WealthRefusalReason,
	WriteOp,
} from "@retrospend/engine/device";
import {
	accountSeenOf,
	categoryRefusalReason,
	chainOnCategory,
	createDeviceEngine as createCoreEngine,
	type DeviceEngine,
	type DeviceEngineOptions,
	envelopeSeenOf,
	holdsCategory,
	TAG,
	wealthRefusalReason,
} from "@retrospend/engine/device";
import { appOpenDeps } from "./engine-db/app-deps";
import { engineScope } from "./engine-db/names";
import type { OpenDeps } from "./engine-db/open";
import { openEngineStorage } from "./engine-db/storage";
import { registerLiveEngine } from "./engine-db/sweep";
import type { Outbox } from "./outbox";
import { createPendingSource, type OutboxPending } from "./pendingSource";

// The device engine on the phone, behind the dev flag
// EXPO_PUBLIC_DEV_DEVICE_ENGINE=1: the core (@retrospend/engine/device) with
// this app's log and its encrypted database (engine-db/), so a launch reads
// figures from disk at once and then pulls only what changed; without one (no
// key store, no SQLCipher, a full disk) the engine is memory-only and every
// launch pulls everything. Only the dev hook (useDeviceEngine.ts) requires
// this file, and only when the flag is set, so a build without it leaves the
// whole engine out of the bundle. scripts/check-release-bundle.sh greps for
// TAG (defined in the core): it must not appear in a release bundle.
export {
	type DeviceEngine,
	type DeviceEngineOptions,
	type DeviceReads,
	type DeviceStatus,
	PULL_AFTER_MS,
} from "@retrospend/engine/device";

const warn = (what: string, detail?: string) =>
	console.warn(`${TAG}: ${what}`, detail ?? "");

export const createDeviceEngine = (
	api: DeviceApi,
	userId: string,
	now: () => number = Date.now,
	options: DeviceEngineOptions = {},
): DeviceEngine =>
	createCoreEngine(api, userId, now, {
		...options,
		warn: options.warn ?? warn,
	});

interface Held {
	api: RetrospendClient;
	userId: string;
	outbox: Outbox | undefined;
	engine: DeviceEngine;
	pending: OutboxPending | null;
	unregister: () => void;
	/** The engine's file scope; null for a memory-only engine. */
	scope: string | null;
}

const engines = new WeakMap<RetrospendClient, Held>();
/** The engine that holds each scope's file in this process: at most one. */
const byScope = new Map<string, Held>();

/**
 * The engine running now for this account and server, with the client and
 * outbox it was made for, or null. The background task runs the poster on it
 * instead of building a second engine over the same file.
 */
export function liveEngineOf(
	origin: string,
	userId: string,
): {
	api: RetrospendClient;
	outbox: Outbox | undefined;
	engine: DeviceEngine;
} | null {
	const held = byScope.get(engineScope(origin, userId));
	return held && !held.engine.disposed
		? { api: held.api, outbox: held.outbox, engine: held.engine }
		: null;
}

/**
 * Ends an engine its maker built for a short job (the background task): it is
 * closed without wiping its file, and takes back only its own entry from the
 * sweep and the scope table, never one an engine made after it has put there.
 */
export async function releaseEngine(api: RetrospendClient): Promise<void> {
	const held = engines.get(api);
	if (!held) return;
	engines.delete(api);
	try {
		await held.engine.dispose({ wipe: false });
	} finally {
		held.unregister();
		if (held.scope && byScope.get(held.scope) === held)
			byScope.delete(held.scope);
	}
}

/** What a save, an edit and a delete need of the engine of their client. */
export interface DeviceWrites {
	/** What the device booked for `op` and the version it was based on; null when it could not. `replacing` leaves unsent entries out (see `DeviceEngine.book`). */
	book(op: WriteOp, replacing?: readonly string[]): Promise<BookedWrite | null>;
	/** Holds the device preview against the server's dry run; never throws, shows nothing. */
	comparePreview(op: WriteOp, server: ServerPreview): Promise<void>;
	/** `DeviceEngine.pullsBegun`: what an ack carries, so a later pull retires the write. */
	pullsBegun(): number;
	/** The pulled row as the body that saves it again, for Try again; null when it cannot be read. */
	storedRebase(id: string): Promise<Rebase | null>;
	/** A pull that began after pull `pull` finished without this expense (see DeviceEngine). */
	absentSince(
		id: string,
		pull: number,
		table?: "expenses" | "accounts" | "transfers" | "categories",
	): Promise<boolean>;
	/** The account as a pull left it (its version and stored balance), or null when it is not there. */
	storedAccount(id: string): Promise<AccountSeen | null>;
	/** The category as a pull left it (its version), or null when it is not there or has no version. */
	storedCategory(id: string): Promise<CategorySeen | null>;
	/** The envelope as a pull left it (its version), or null when it is not there or has no version: what Try again re-bases on. */
	storedEnvelope(id: string): Promise<EnvelopeSeen | null>;
	/**
	 * The envelope as the device sees it: the pulled row with this phone's own
	 * writes laid over it (an acked edit's answered version included). Null when
	 * the store is not a whole copy, the envelope is not there or has no version.
	 */
	overlayEnvelope(id: string): Promise<EnvelopeSeen | null>;
	/**
	 * Why the device refuses `op` (a name taken, an id taken, "Sync first"), for
	 * a screen that shows the refusal instead of writing online. Null when it
	 * books, when the device is not ready, or for a refusal the server decides.
	 */
	categoryRefusal(op: CategoryOp): Promise<CategoryRefusalReason | null>;
	/**
	 * Why the device refuses an account write or a transfer (its own rules), for
	 * a sheet that shows the refusal instead of writing online. Null when it
	 * books, when the device is not ready, and for what the server decides (a
	 * missing rate, a missing row, a taken id, a move the server handles).
	 */
	wealthRefusal(
		op: AccountOp | TransferOp,
	): Promise<WealthRefusalReason | null>;
	/**
	 * The categories as the device sees them: the pulled rows with this phone's
	 * own unsent and unpulled writes laid over them (names included). Null when
	 * the store is not a whole copy or cannot be read.
	 */
	overlayCategories(): Promise<readonly CategoryRow[] | null>;
	/**
	 * The client ids of the category entries (a create or an edit) the server
	 * has not accepted yet, oldest first: a write that names `categoryId` waits
	 * for them. Read from the phone's lists as they are now.
	 */
	chainOnCategory(categoryId: string): Promise<string[]>;
	/**
	 * Whether a write the phone holds (open, parked, or accepted and not pulled
	 * back) files an expense or a template under `categoryId`: the create of the
	 * category cannot be taken back then. Fails closed: with no lists it holds.
	 */
	categoryHeld(categoryId: string): Promise<boolean>;
	/**
	 * The account as the device sees it: the pulled row with the phone's own
	 * unsent writes laid over it, for a sheet that shows or names the balance.
	 * Null when the store is not a whole copy or the account is not there.
	 */
	overlayAccount(id: string): Promise<AccountSeen | null>;
	/** The recurring template as a pull that began after pull `pull` left it; null while none has finished. */
	templateSince(
		id: string,
		pull: number,
		dueAt: Date,
		expenseId: string,
	): Promise<TemplateSeen | null>;
	/**
	 * Books a person's assign, move or cover over the writes still waiting and
	 * answers typed (booked, unchanged, online, busy, blocked, refused). The
	 * outbox is read again first. `gate.budgetMoves` is the server's
	 * features.budgetMoves. `gate.replacing` leaves unsent entries out of the
	 * booking (see `DeviceEngine.bookMovement`).
	 */
	bookMovement(
		op: MovementOp,
		gate: {
			readonly budgetMoves: boolean;
			readonly replacing?: readonly string[];
		},
	): Promise<MovementAnswer>;
	/**
	 * Whether the unsent movement `clientId` may be discarded (see
	 * `DeviceEngine.discardMovement`). The outbox is read again first.
	 */
	discardMovement(clientId: string): Promise<MovementDiscard>;
	/**
	 * Books a person's set-target, rename or regroup over the writes still
	 * waiting and answers typed (see `DeviceEngine.bookEnvelopeEdit`). The
	 * outbox is read again first. `gate.envelopeEdits` is the server's
	 * features.envelopeEdits; `gate.replacing` leaves entries out of the booking.
	 */
	bookEnvelopeEdit(
		op: EnvelopeOp,
		gate: {
			readonly envelopeEdits: boolean;
			readonly replacing?: readonly string[];
		},
	): Promise<EnvelopeAnswer>;
	/**
	 * Whether the unsent envelope edit `clientId` may be discarded (see
	 * `DeviceEngine.discardEnvelopeEdit`). The outbox is read again first.
	 */
	discardEnvelopeEdit(clientId: string): Promise<EnvelopeDiscard>;
	/** Reads the outbox lists again, after a change the engine should see. */
	refresh(): Promise<void>;
}

/** What the recurring poster needs of the engine of its client. */
export interface DevicePoster
	extends Pick<DeviceWrites, "book" | "pullsBegun" | "refresh"> {
	/** The plan of each template's due periods over the pulled rows (see `DeviceEngine.planPoster`); null when it cannot be made. */
	planPoster(
		input: Omit<PosterPlansInput, "now">,
	): Promise<readonly PosterTemplatePlan[] | null>;
}

/** What a bulk categorize or delete needs of the engine of its client. */
export interface DeviceBulkWrites {
	/** What the device books for a bulk categorize or delete; null when it could not. */
	bookBulk(op: BulkOp): Promise<BulkBooked | null>;
	/** `comparePreview` for a bulk action. */
	comparePreviewBulk(op: BulkOp, server: ServerPreview): Promise<void>;
	/** The server took bulk action `key`: its booking is held against the answer and the next pull. */
	settleBulk(
		key: string,
		booked: BulkBooked | null,
		answer: BulkAnswer,
		ids: readonly string[],
	): void;
	/** Bulk action `key` was undone: its rows are not compared. */
	undoneBulk(key: string): void;
	/** The ids of bulk actions the server took that no pull has settled: "Sync first" for another action over them. */
	bulkUnsettled(): ReadonlySet<string>;
}

/** The bulk side of the engine of `api`, or null when it has none (or it was disposed). */
export function bulkWritesFor(api: RetrospendClient): DeviceBulkWrites | null {
	const held = engines.get(api);
	if (!held || held.engine.disposed) return null;
	const { engine } = held;
	return {
		bookBulk: (op) => engine.bookBulk(op),
		comparePreviewBulk: async (op, server) => {
			await engine.comparePreviewBulk(op, server);
		},
		settleBulk: (key, booked, answer, ids) =>
			engine.settleBulk(key, booked, answer, ids),
		undoneBulk: (key) => engine.undoneBulk(key),
		bulkUnsettled: () => engine.bulkUnsettled(),
	};
}

/** The poster side of the engine of `api`, or null when it has none (or it was disposed). */
export function posterFor(api: RetrospendClient): DevicePoster | null {
	const writes = writesFor(api);
	const held = engines.get(api);
	if (!writes || !held) return null;
	const { engine } = held;
	return {
		book: writes.book,
		pullsBegun: writes.pullsBegun,
		refresh: writes.refresh,
		planPoster: (input) => engine.planPoster(input),
	};
}

/** The write side of the engine of `api`, or null when it has none (or it was disposed). */
export function writesFor(api: RetrospendClient): DeviceWrites | null {
	const held = engines.get(api);
	if (!held || held.engine.disposed) return null;
	const { engine, pending } = held;
	return {
		book: (op, replacing) => engine.book(op, replacing),
		comparePreview: async (op, server) => {
			await engine.comparePreview(op, server);
		},
		pullsBegun: () => engine.pullsBegun,
		storedRebase: (id) => engine.storedRebase(id),
		absentSince: (id, pull, table) => engine.absentSince(id, pull, table),
		storedAccount: (id) => engine.storedAccount(id),
		storedCategory: (id) => engine.storedCategory(id),
		storedEnvelope: (id) => engine.storedEnvelope(id),
		overlayEnvelope: (id) =>
			engine.readWithPending((view) => envelopeSeenOf(view, id)),
		categoryRefusal: async (op) =>
			categoryRefusalReason(await engine.bookRefusal(op)),
		wealthRefusal: async (op) =>
			wealthRefusalReason(await engine.bookRefusal(op)),
		overlayCategories: () =>
			engine.readWithPending((view) => view.list("categories")),
		chainOnCategory: async (categoryId) => {
			if (!pending) return [];
			await pending.refresh();
			return chainOnCategory(pending.entries(), categoryId);
		},
		categoryHeld: async (categoryId) => {
			if (!pending) return true;
			await pending.refresh();
			return holdsCategory(pending.entries(), categoryId);
		},
		overlayAccount: (id) =>
			engine.readWithPending((view) => accountSeenOf(view, id)),
		templateSince: (id, pull, dueAt, expenseId) =>
			engine.templateSince(id, pull, dueAt, expenseId),
		bookMovement: async (op, gate) => {
			await pending?.refresh();
			return engine.bookMovement(op, gate);
		},
		discardMovement: async (clientId) => {
			await pending?.refresh();
			return engine.discardMovement(clientId);
		},
		bookEnvelopeEdit: async (op, gate) => {
			await pending?.refresh();
			return engine.bookEnvelopeEdit(op, gate);
		},
		discardEnvelopeEdit: async (clientId) => {
			await pending?.refresh();
			return engine.discardEnvelopeEdit(clientId);
		},
		refresh: () => pending?.refresh() ?? Promise.resolve(),
	};
}

/**
 * The one engine of a client, account and server. A client outlives a sign
 * out, so a different account on it gets an engine of its own, never the old
 * rows, and the old one is disposed with its file and key; so is one the
 * sweep has stopped, which a new sign-in replaces. `origin` null (no server
 * connected) means memory-only.
 */
export function engineFor(
	api: RetrospendClient,
	userId: string,
	origin: string | null = null,
	deps: OpenDeps = appOpenDeps(warn),
	outbox?: Outbox,
): DeviceEngine {
	const held = engines.get(api);
	if (
		held?.userId === userId &&
		held.outbox === outbox &&
		!held.engine.disposed
	)
		return held.engine;
	const scope = origin ? engineScope(origin, userId) : null;
	// One engine holds a scope's file: an engine another client made for it (the
	// background task's) is closed first, and this one opens the file only once
	// that has finished. The client's own earlier engine is wiped, as before,
	// and awaited the same way, so its wipe never lands on the file opened here.
	const rival = scope ? byScope.get(scope) : undefined;
	held?.unregister();
	const previous = [held, rival].filter(
		(h, i, all): h is Held =>
			h !== undefined && !h.engine.disposed && all.indexOf(h) === i,
	);
	const gone = Promise.all(
		previous.map((h) =>
			h.engine.dispose({ wipe: h === held }).catch(() => undefined),
		),
	);
	for (const h of previous) {
		h.unregister();
		if (h.scope && byScope.get(h.scope) === h) byScope.delete(h.scope);
	}
	// The engine reads the phone's unsent and acked writes through the outbox.
	const pending = outbox ? createPendingSource(outbox) : null;
	void pending?.refresh().catch(() => undefined);
	const engine = createDeviceEngine(api, userId, Date.now, {
		...(pending ? { pending } : {}),
		storage: scope
			? async (hooks) => {
					await gone;
					return openEngineStorage(deps, scope, hooks);
				}
			: undefined,
	});
	const unregister = scope
		? registerLiveEngine(scope, () => engine.dispose({ wipe: true }))
		: () => undefined;
	const next: Held = {
		api,
		userId,
		outbox,
		engine,
		pending,
		unregister,
		scope,
	};
	engines.set(api, next);
	if (scope) byScope.set(scope, next);
	return engine;
}
