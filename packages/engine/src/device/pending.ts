import { EnvelopeError } from "@retrospend/domain/envelope/errors";
import { ackedTableOf } from "@retrospend/domain/recurring-post/acked-table";
import { BudgetUnreadable, filterFieldsOf } from "../budget-book";
import type { CategoryChange } from "../category-rows";
import type { RowChange } from "../changes";
import {
	differingEnvelopeColumns,
	ENVELOPE_SERVER_DECIDED,
} from "../envelope-columns";
import type { EnvelopeChange } from "../envelope-rows";
import { ConflictError } from "../errors";
import {
	type ExpenseRow,
	type TextFreeExpenseRow,
	withoutText,
} from "../expenses";
import { storedRowOf } from "../movement-kit";
import {
	type DeviceMovementState,
	deviceMovementState,
} from "../movement-snapshot";
import type { CategoryRow, Store, TableName, TableRows, Tx } from "../port";
import {
	type TemplateRow,
	type TextFreeTemplateRow,
	templateWithoutText,
} from "../templates";
import { applyChanges } from "../undo";
import { differingColumns } from "../wealth-columns";
import {
	isWealthTable,
	type WealthChange,
	type WealthTable,
} from "../wealth-rows";
import { sameColumnValue } from "../write-parity";
import { rebookedRows } from "./movement-replay";

// Writes the device has booked and the server has not shown back yet, read
// as an overlay for the three readers that need them (the device preview, the
// write compare and the K9 swap gate). Never for a screen: a figure on screen
// is the server's (AGENTS 6.1), so the engine's own reads and its compare run
// over the store a pull left, and only `readWithPending` lays entries over it.
//
// The phone owns the lists (outbox and acked, in one order) and hands them in
// through `PendingSource`; this file owns what an entry has to carry, which
// entries count, and how they are replayed.

/** One expense an entry changed, as the device booked it: no title, description or location. */
export interface ExpenseChange {
	readonly table: "expenses";
	readonly id: string;
	readonly before: TextFreeExpenseRow | null;
	readonly after: TextFreeExpenseRow | null;
}

/** One recurring template an entry changed: no name, website or payment source, and no joined category. */
export interface TemplateChange {
	readonly table: "recurringTemplates";
	readonly id: string;
	readonly before: TextFreeTemplateRow | null;
	readonly after: TextFreeTemplateRow | null;
}

/**
 * One budget movement an entry appended: never edited, so `before` is always
 * null and a discard deletes it. The row holds no text.
 */
export interface MovementChange {
	readonly table: "budgetMovements";
	readonly id: string;
	readonly before: null;
	readonly after: TableRows["budgetMovements"];
	/**
	 * A SET only: the Assigned (minor units of the book currency) the write was
	 * asked to reach. The row's amount is the delta the device computed for the
	 * preview; the server computes its own at send, so the overlay replays the
	 * SET to this target over the book as it stands (movement-replay.ts).
	 */
	readonly target?: number;
}

/**
 * One account, leg, snapshot, rate switch or transfer row an entry changed:
 * an account without its name, a transfer without its note (wealth-rows.ts).
 */
/** One category an entry created or edited: no name (the overlay gets it from `PendingEntry.categoryNames`). */
export type { CategoryChange, EnvelopeChange, WealthChange };

export type PendingChange =
	| ExpenseChange
	| TemplateChange
	| WealthChange
	| CategoryChange
	| MovementChange
	| EnvelopeChange;

/** One write in the outbox or the acked list; the engine reads it and never changes it. */
export interface PendingEntry {
	readonly clientId: string;
	/**
	 * The server's entity name ("expenses", "recurring", "categories", ...), the
	 * row the write is about (`targetId`) and the request it sends (`payload`),
	 * as the phone's outbox keeps them. The guards that must see an entry the
	 * device could not book (no rate) or that a booking refused read them,
	 * since such an entry has no `changes`. Every entry the phone has is in the
	 * list, booked or not.
	 */
	readonly entity: string;
	readonly targetId: string;
	readonly payload: unknown;
	/** Epoch ms the device booked it: the compare's `rates_moved` clock. */
	readonly bookedAt: number;
	/** Each row it changed, in the order the device changed them. Empty for an `unbooked` entry. */
	readonly changes: readonly PendingChange[];
	/** The names of the fields the person changed. The phone's re-base reads it; the overlay does not. */
	readonly changed: readonly string[];
	/**
	 * The names an entry gives categories (a create's, a rename's), by category
	 * id. The phone reads them from the entry's payload and holds them in
	 * memory only: a `change` never keeps text. The overlay lays them over the
	 * category rows it replays, so a name check sees the device's own unsent
	 * names beside the pulled ones. Absent, a created category reads with no
	 * name (and so takes no name from a later check).
	 */
	readonly categoryNames?: Readonly<Record<string, string>>;
	/**
	 * The same for envelopes: the name a queued rename gives an envelope, by
	 * envelope id, read by the phone from the entry's payload and held in memory
	 * only (an `EnvelopeChange` never keeps text). The overlay lays it over the
	 * row it replays, so a queued rename shows until a pull brings it back.
	 */
	readonly envelopeNames?: Readonly<Record<string, string>>;
	/** Waiting for the person: its send was refused. Its rows may never reach the server. */
	readonly parked: boolean;
	/** The device could not book it (no rate); the server will, and the overlay never counts it. */
	readonly unbooked?: "no_rate";
	/**
	 * Set once the server accepted it, which moves it to the acked list. An
	 * entry stacked on it then has `version` of its `before` rows set to
	 * `ack.version`, which is how the overlay finds its base.
	 */
	readonly ack?: {
		/** The `updatedAt` the answer named for the row, null for a delete. */
		readonly version: string | null;
		/** A recurring confirm's booked expense, which `version` (the template's) does not name; absent from a server before contract 1.12.0. */
		readonly expenseVersion?: string;
		/**
		 * `DeviceEngine.pullsBegun` when the ack arrived. A pull that began
		 * after it has seen the write; one that was running then may not have.
		 * A list loaded from disk restarts at 0, so the first pull of a run
		 * retires what the last run left.
		 */
		readonly pull: number;
	};
}

/** What the phone gives the engine to read its pending writes and to settle the ones a pull retired. */
export interface PendingSource {
	/** Reads the phone's lists again; the engine awaits it before each pull begins. */
	refresh?(): Promise<void>;
	/** The outbox and the acked list in one order, oldest first. */
	entries(): readonly PendingEntry[];
	/** Takes `clientIds` out of the acked list: a pull compared them. */
	retire(clientIds: readonly string[]): void;
	/** Entries that left the list without a pull (undone, or aged out), once each. */
	takeLeft(): readonly {
		readonly entry: PendingEntry;
		readonly code: "undone" | "expired";
	}[];
}

/** The text a created row has in an overlay: the device keeps none, so it never shows. */
export const CREATE_TEXT = { title: "", description: null, location: null };

/** The same for a created template: no name, website, payment source or category. */
export const CREATE_TEMPLATE_TEXT = {
	name: "",
	websiteUrl: null,
	paymentSource: null,
	category: null,
};

/** The same for a created account: no name. */
export const CREATE_ACCOUNT_TEXT = { name: "" };

/** The same for a created transfer: no note. */
export const CREATE_TRANSFER_TEXT = { note: null };

/**
 * Whether the overlay replays `entry`. A parked entry may never be sent and an
 * unbooked one has no device booking, so neither counts. An acked one counts
 * until a pull that began after its ack has finished: from then on the store
 * holds the server's row. `settledPull` is the number of the latest finished
 * pull in `DeviceEngine.pullsBegun` terms (0 before any).
 */
export function countsInOverlay(entry: PendingEntry, settledPull: number) {
	if (entry.parked || entry.unbooked) return false;
	return entry.ack === undefined || settledPull <= entry.ack.pull;
}

/** The acked entries a finished pull has seen: compared, then retired. */
export const retiredBy = (
	entries: readonly PendingEntry[],
	settledPull: number,
) =>
	entries.filter(
		(e) =>
			e.ack !== undefined &&
			!e.parked &&
			!e.unbooked &&
			settledPull > e.ack.pull,
	);

/**
 * A row with the columns a device-created row may lack (the sync sets them)
 * at their defaults, through the one owner of those defaults.
 */
function settled(row: TextFreeExpenseRow): Record<string, unknown> {
	const f = filterFieldsOf(row as ExpenseRow);
	return {
		...row,
		keepInWealth: f.keepInWealth,
		isAmortizedChild: f.isAmortizedChild,
		parentId: f.parentId,
		amortizeMode: f.amortizeMode,
		recurringTemplateId: row.recurringTemplateId ?? null,
		budgetEnvelopeId: row.budgetEnvelopeId ?? null,
	};
}

/** The same for a created category: no name until the entry's `categoryNames` gives one. */
export const CREATE_CATEGORY_TEXT = { name: "" };

/** The text a created row of `table` has in an overlay (none for rows without text). */
function createTextOf(table: TableName): Record<string, unknown> {
	switch (table) {
		case "categories":
			return CREATE_CATEGORY_TEXT;
		case "recurringTemplates":
			return CREATE_TEMPLATE_TEXT;
		case "accounts":
			return CREATE_ACCOUNT_TEXT;
		case "transfers":
			return CREATE_TRANSFER_TEXT;
		case "legs":
		case "snapshots":
		case "rateSwitches":
		case "budgetMovements":
		// An envelope edit always has the row it edits (its name stays the store's).
		case "envelopes":
			return {};
		default:
			return CREATE_TEXT;
	}
}

/** An account's, a category's and an envelope's version is a number; every other row's is the `updatedAt` text. */
const ackedVersion = (table: TableName, version: string) =>
	table === "accounts" || table === "categories" || table === "envelopes"
		? Number(version)
		: version;

/**
 * Whether the stored expense is the one an entry's `before` names: every
 * column the device keeps, decimals by value (a pulled row's text is the
 * server's, a device-booked row's is the column's scale), the rest exactly.
 */
function isBeforeExpense(current: unknown, expected: unknown): boolean {
	if (current === null || expected === null) return current === expected;
	const stored = settled(withoutText(current as ExpenseRow));
	const wanted = settled(expected as TextFreeExpenseRow);
	return [...new Set([...Object.keys(stored), ...Object.keys(wanted)])].every(
		(column) => sameColumnValue(column, stored[column], wanted[column]),
	);
}

/**
 * The same for a template, over the columns the device keeps outside the
 * store. A column the outbox's round trip dropped (undefined) is a null one.
 */
function isBeforeTemplate(current: unknown, expected: unknown): boolean {
	if (current === null || expected === null) return current === expected;
	const stored: Record<string, unknown> = templateWithoutText(
		current as TemplateRow,
	);
	const wanted = expected as Record<string, unknown>;
	return [...new Set([...Object.keys(stored), ...Object.keys(wanted)])].every(
		(column) =>
			sameColumnValue(column, stored[column] ?? null, wanted[column] ?? null),
	);
}

/**
 * The same for the account family, over every column the device keeps, except
 * an account's `version`: it is the server's, a placeholder on the device
 * until the ack names it, and another entry (a transfer through the account)
 * holds the account as the placeholder had it. The version is checked at send
 * (expectedVersion), and a changed account differs in a column anyway.
 */
function isBeforeWealth(
	current: unknown,
	expected: unknown,
	table: WealthTable,
): boolean {
	if (current === null || expected === null) return current === expected;
	return (
		differingColumns(
			table,
			current as object,
			expected as object,
			BEFORE_SKIPPED[table] ?? [],
		).length === 0
	);
}

/** Columns a stored row has that an entry's text-free row does not, or that the ack names (the version). */
const BEFORE_SKIPPED: Partial<Record<WealthTable, readonly string[]>> = {
	accounts: ["name", "version"],
	transfers: ["note"],
};

/**
 * The same for a category: every column the entry keeps. The name is the one
 * column not compared (it is never kept; the store's text stands), and a
 * rename moves the version, which is compared, so a category another device
 * renamed is a changed row. A stacked entry's `before` version is the one its
 * predecessor left (a placeholder, or the ack's once the outbox stamps it).
 */
function isBeforeCategory(current: unknown, expected: unknown): boolean {
	if (current === null || expected === null) return current === expected;
	const stored = current as CategoryRow;
	const wanted = expected as Omit<CategoryRow, "name">;
	return (
		stored.kind === wanted.kind &&
		stored.color === wanted.color &&
		(stored.icon ?? null) === (wanted.icon ?? null) &&
		stored.excludeByDefault === wanted.excludeByDefault &&
		stored.version === wanted.version
	);
}

/**
 * The same for an envelope: every column the entry keeps (the name is the one
 * not kept; the store's stands). The version is compared, so an envelope
 * another device edited is a changed row, and a stacked entry's `before`
 * version is the one its predecessor left (a placeholder, or the ack's once
 * the outbox stamps it).
 */
const isBeforeEnvelope = (current: unknown, expected: unknown) =>
	current !== null &&
	expected !== null &&
	differingEnvelopeColumns(current as object, expected as object, [
		"name",
		...ENVELOPE_SERVER_DECIDED,
	]).length === 0;

/**
 * A movement is only ever appended: its `before` is "no such row", so the
 * entry is replayed only while no row of that id is there (a pull that
 * brought it, or another entry that booked it, leaves it out).
 */
const isBeforeMovement = (current: unknown, expected: unknown) =>
	current === null && expected === null;

const isBefore = (current: unknown, expected: unknown, table: TableName) =>
	table === "recurringTemplates"
		? isBeforeTemplate(current, expected)
		: table === "categories"
			? isBeforeCategory(current, expected)
			: table === "budgetMovements"
				? isBeforeMovement(current, expected)
				: table === "envelopes"
					? isBeforeEnvelope(current, expected)
					: isWealthTable(table)
						? isBeforeWealth(current, expected, table)
						: isBeforeExpense(current, expected);

/**
 * The server-decided columns of an envelope (start month, sort order) as the
 * store holds them, for each one the edit left alone: a pull may have brought
 * the server's value since the edit was booked, and the booked copy of it is
 * stale (envelope-columns.ts ENVELOPE_SERVER_DECIDED).
 */
function serverDecidedKept(
	before: object,
	after: object,
	current: object,
): Record<string, unknown> {
	const kept: Record<string, unknown> = {};
	for (const column of ENVELOPE_SERVER_DECIDED) {
		const row = (r: object) => (r as Record<string, unknown>)[column] ?? null;
		if (row(before) === row(after)) kept[column] = row(current);
	}
	return kept;
}

/**
 * Replays one entry over `tx`. A row it would change must equal its `before`
 * on every column the device keeps, as the entries before it left it (so a
 * chain is held against the row its predecessor wrote, not the store's). Any
 * row that does not (a pull brought a newer one, another entry moved it)
 * leaves the whole entry out and the store as it was, so a posted expense is
 * never shown beside a template that has not moved. An edit lays its fields
 * over the stored row, so the text stays the store's; a create has the fixed
 * placeholder text.
 *
 * An acked entry's `ack.version` is the server's version of the row it names:
 * the template's for an entry that changed one (a confirm or skip answers with
 * the template's), the expense's otherwise.
 */
export async function replayEntry(
	tx: Tx,
	entry: PendingEntry,
	who?: OverlayWho,
) {
	const changes = who ? await rebasedChanges(tx, entry, who) : entry.changes;
	const versioned = ackedTableOf(changes);
	try {
		applyChanges(tx, changes as readonly RowChange[], "before", {
			matches: isBefore,
			rowFor: (c, current) => {
				if (c.after === null) return null;
				return {
					...(current ?? createTextOf(c.table)),
					...c.after,
					// A category's name comes from the entry's memory-only names, else the store's.
					...(c.table === "categories" &&
					entry.categoryNames?.[c.id] !== undefined
						? { name: entry.categoryNames[c.id] }
						: {}),
					// An envelope's name comes from the entry's memory-only names, else the store's.
					...(c.table === "envelopes" &&
					entry.envelopeNames?.[c.id] !== undefined
						? { name: entry.envelopeNames[c.id] }
						: {}),
					// What the server decides at send stays as the store holds it unless this edit changed it.
					...(c.table === "envelopes" && current && c.before
						? serverDecidedKept(c.before, c.after, current)
						: {}),
					// A write that does not name the account's version (a transfer through
					// it) leaves the version the account holds; its own count is a placeholder.
					...(c.table === "accounts" && current && versioned !== "accounts"
						? { version: (current as { version: number }).version }
						: {}),
					...(entry.ack?.version && c.table === versioned
						? { version: ackedVersion(c.table, entry.ack.version) }
						: {}),
				} as RowChange["after"];
			},
		});
	} catch (error) {
		if (!(error instanceof ConflictError)) throw error;
	}
}

/** Whose book the overlay reads and at what instant: what a queued SET needs to be replayed over the book as it stands. */
export interface OverlayWho {
	readonly userId: string;
	readonly now: Date;
}

/**
 * A queued SET's rows as the server will write them: the delta is recomputed
 * against the Assigned the book holds at this point of the replay (the pulled
 * rows and the entries before it), through the domain's assignRows. Without
 * `who`, a budget that cannot be read, or a SET with no target, it replays as
 * booked. A SET the domain would now refuse (the server refuses it at send and
 * the entry parks) or that has nothing left to do writes no row.
 */
async function rebasedChanges(
	tx: Tx,
	entry: PendingEntry,
	who: OverlayWho,
): Promise<readonly PendingChange[]> {
	const isSet = (c: PendingChange): c is MovementChange =>
		c.table === "budgetMovements" &&
		c.after.kind === "SET" &&
		c.target !== undefined;
	if (!entry.changes.some(isSet)) return entry.changes;
	let state: DeviceMovementState | null;
	try {
		state = await deviceMovementState(tx, who.userId, who.now);
	} catch (error) {
		if (error instanceof BudgetUnreadable) return entry.changes;
		throw error;
	}
	if (!state) return entry.changes;
	const book = state;
	return entry.changes.flatMap((c): PendingChange[] => {
		if (!isSet(c) || tx.get("budgetMovements", c.id) !== undefined) return [c];
		try {
			return rebookedRows(c.after, c.target, book).map(
				(row): MovementChange => ({
					table: "budgetMovements",
					id: row.id,
					before: null,
					after: storedRowOf(row, book.bookId, book.snapshot.currency),
					target: c.target as number,
				}),
			);
		} catch (error) {
			if (error instanceof EnvelopeError) return [];
			throw error;
		}
	});
}

/** Thrown after the read ran, so its transaction rolls back instead of committing. */
class Discard extends Error {}

/**
 * Runs `read` over `store` with every entry that counts replayed in order, in
 * a transaction that is thrown away: the store is exactly as it was.
 */
export async function readOverlaid<R>(
	store: Store,
	entries: readonly PendingEntry[],
	settledPull: number,
	read: (view: Tx) => R | Promise<R>,
	/** Needed to replay a queued SET over the book as it stands; without it a SET replays as booked. */
	who?: OverlayWho,
): Promise<R> {
	let result: { value: R } | undefined;
	try {
		await store.transaction(async (tx) => {
			for (const entry of entries)
				if (countsInOverlay(entry, settledPull))
					await replayEntry(tx, entry, who);
			result = { value: await read(tx) };
			throw new Discard();
		});
	} catch (error) {
		if (!(error instanceof Discard)) throw error;
	}
	return (result as { value: R }).value;
}
