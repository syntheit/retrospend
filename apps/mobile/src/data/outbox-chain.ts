import { BUDGET_ENTITY } from "@retrospend/api-client/budget-wire";
import { ENVELOPE_UPDATE_ENTITY } from "@retrospend/api-client/envelope-wire";
import { envelopeLaneOf } from "@retrospend/domain/envelope/envelope-lane";
import { ackedTableOf } from "@retrospend/domain/recurring-post/acked-table";
import type { PendingChange } from "@retrospend/engine/device";
import { decodeRow, encodeRow } from "./engine-db/serialize";
import type {
	BaseVersion,
	DeviceBooking,
	NewOutboxEntry,
	OutboxEntry,
	OutboxOrigin,
} from "./outbox";

// The rules that keep a chain of writes to one row in order: who waits on
// whom, what a stamp is written into, and how an entry is stored. Pure
// functions over entries; outbox.ts owns the store and the order of steps.

/**
 * The columns of each table that hold a person's text. A `device` row never
 * keeps them (design item 2): the entry's payload already has the text. Each
 * list is a copy of the engine's (EXPENSE_TEXT_COLUMNS, TEMPLATE_STRIPPED_COLUMNS,
 * ACCOUNT_TEXT_COLUMNS, TRANSFER_TEXT_COLUMNS, CATEGORY_TEXT_COLUMNS,
 * ENVELOPE_TEXT_COLUMNS):
 * the engine stays out of a release bundle, so it cannot be imported here.
 * outbox.test holds each equal to its engine list, so a new text column fails
 * there; the table key makes a new table in `PendingChange` fail to compile.
 */
export const DEVICE_TEXT_COLUMNS = {
	expenses: ["title", "description", "location"],
	recurringTemplates: ["name", "websiteUrl", "paymentSource", "category"],
	accounts: ["name"],
	legs: [],
	snapshots: [],
	rateSwitches: [],
	transfers: ["note"],
	categories: ["name"],
	budgetMovements: [],
	envelopes: ["name"],
} as const satisfies Record<PendingChange["table"], readonly string[]>;

export const PARKED_CHAIN_LOST = "chain_lost";
/**
 * An entry waiting for a category entry that is parked: it parks with it, and
 * goes back in line when that entry does. Never a reason the server gave.
 */
export const PARKED_CATEGORY = "category_parked";
/** The server holds a newer version of the row than the entry was based on. */
export const PARKED_STAMP = "expense_changed";
/** An entry being taken out of line: parked first, so a crash never sends it. */
export const PARKED_DISCARDING = "discarding";
/** An entry whose saved value cannot be read: it is listed, never sent, and holds what waits for it. */
export const PARKED_UNREADABLE = "unreadable";
/**
 * An entry that reads, but whose row cannot be written: no send of it can be
 * counted, so it is held, not parked (its state stays as it was).
 */
export const UNWRITABLE = "unwritable";
const REPLACED = "replaced:";
/** An entry being swapped for `clientId`: parked until the swap is done. */
export const parkedReplacedBy = (clientId: string) => `${REPLACED}${clientId}`;
/** The client id an entry was being replaced by, or null when it was not. */
export const replacementOf = (entry: OutboxEntry): string | null =>
	entry.state === "conflict" && entry.lastError?.startsWith(REPLACED)
		? entry.lastError.slice(REPLACED.length)
		: null;

/**
 * The text columns of `table`. A table that has no list throws: a row of a
 * table nobody declared text for is never kept (fail closed), whatever its
 * type said at compile time (an entry can come from a script or an old build).
 */
function textColumnsOf(table: string): readonly string[] {
	if (!Object.hasOwn(DEVICE_TEXT_COLUMNS, table))
		throw new Error(`Outbox: unknown table "${table}" has no text columns`);
	return DEVICE_TEXT_COLUMNS[table as PendingChange["table"]];
}

function bare<R extends object | null>(table: string, row: R): R {
	if (row === null) return row;
	const out: Record<string, unknown> = { ...row };
	for (const column of textColumnsOf(table)) delete out[column];
	return out as R;
}

/** `device` as the outbox may keep it: every row without its text. */
export function withoutDeviceText(device: DeviceBooking): DeviceBooking {
	return {
		...device,
		changes: device.changes.map(
			(c): PendingChange =>
				({
					...c,
					before: bare(c.table, c.before),
					after: bare(c.table, c.after),
				}) as PendingChange,
		),
	};
}

/** Who made the entry. Entries written before `origin` existed were a person's. */
export const originOf = (entry: Pick<OutboxEntry, "origin">): OutboxOrigin =>
	entry.origin ?? "user";

/**
 * A poster entry always carries its template's stamp: a transport cannot say
 * the post was automatic, so the stamp is the only guard against posting after
 * the template was changed elsewhere (revision 3, item 2). Refused in the
 * shape of the entry, not in a comment.
 */
export function assertStamped(entry: NewOutboxEntry): void {
	if (entry.origin === "poster" && entry.baseVersion === null)
		throw new Error("A poster entry needs the template's version or a chain");
}

/** Whether `entry` waits for `clientId` to be acked and wrote its version. */
export function isChainedTo(entry: OutboxEntry, clientId: string): boolean {
	const base = entry.baseVersion;
	return typeof base === "object" && base !== null && base.after === clientId;
}

/**
 * The ids among `ids` that an entry (open, parked or acked) still names as its
 * target, or that `alsoNamed` holds: bulk actions the server took and no pull
 * has settled, which never enter the outbox. The one "this row is not synced"
 * check: the queue's undo and the phone's bulk actions read it.
 */
export function targetsWithEntries(
	entries: readonly Pick<OutboxEntry, "targetId">[],
	ids: readonly string[],
	alsoNamed: ReadonlySet<string> = new Set(),
): string[] {
	const named = new Set(entries.map((e) => e.targetId));
	return ids.filter((id) => named.has(id) || alsoNamed.has(id));
}

/**
 * Whether `entry` waits for the entry `clientId` (an expense, a template or
 * another write that names a category the server has not been told of). This
 * is a different link from `baseVersion`: it crosses rows, and it carries no
 * version, only the order and the fate of the entry it names.
 */
export const waitsFor = (entry: OutboxEntry, clientId: string): boolean =>
	entry.chainOn?.includes(clientId) === true;

/** What the lists show for an entry whose value cannot be read. Its key still says who it is and where it stood; its row is not known. */
export const unreadableEntry = (
	clientId: string,
	seq: number,
): OutboxEntry => ({
	clientId,
	entity: PARKED_UNREADABLE,
	kind: "update",
	// Right for a create. An entry for another row that waits for it names it.
	targetId: clientId,
	baseVersion: null,
	payload: {},
	createdAt: new Date(0).toISOString(),
	attempts: 0,
	networkFailures: 0,
	serverErrors: 0,
	state: "conflict",
	lastError: PARKED_UNREADABLE,
	seq,
});

export const isUnreadable = (
	entry: Pick<OutboxEntry, "state" | "lastError">,
): boolean =>
	entry.state === "conflict" && entry.lastError === PARKED_UNREADABLE;

/** Whether `entry` waits, by either link, for an entry that cannot be read: held as it is until that one can be. */
export const waitsForUnreadable = (
	entry: OutboxEntry,
	others: readonly OutboxEntry[],
): boolean =>
	others.some(
		(o) =>
			isUnreadable(o) &&
			(isChainedTo(entry, o.clientId) || waitsFor(entry, o.clientId)),
	);

/** The ids in `chainOn` that `entry` waits for and `others` still holds. */
export function heldBy(
	entry: Pick<OutboxEntry, "chainOn">,
	others: readonly Pick<OutboxEntry, "clientId" | "state">[],
): { open: boolean; parked: boolean } {
	const held = others.filter((o) => entry.chainOn?.includes(o.clientId));
	return {
		open: held.some((o) => o.state !== "conflict"),
		parked: held.some((o) => o.state === "conflict"),
	};
}

/**
 * The entity names of writes that never move Left or To assign: an account's
 * own balance and legs, and an envelope's rename or regroup ("envelopeUpdate";
 * a target, "envelopeTarget", is not here: it can change how a month closes).
 * A copy of the engine's list (LEAVES_BUDGET_ALONE in movement-gate.ts), which
 * stays out of a release bundle: deviceMovements.test holds the two equal.
 * Every other name counts as moving the budget (fail closed).
 */
export const LEAVES_BUDGET_ALONE: ReadonlySet<string> = new Set([
	"accounts",
	ENVELOPE_UPDATE_ENTITY,
]);

/**
 * Whether a budget movement waits for the entries `before` it: any write that
 * moves the budget, open or parked. The device booked the movement over those
 * writes (a SET replays to the Assigned it was asked to reach over the book
 * as it stands), so the server must have them first: it is never sent ahead of
 * one, and a parked one holds it until it is discarded or sent. Other
 * movements are ordered by their shared `targetId`, not here.
 */
export function waitsForBudgetWrites(
	entry: Pick<OutboxEntry, "entity">,
	before: readonly Pick<OutboxEntry, "entity">[],
): boolean {
	return (
		entry.entity === BUDGET_ENTITY &&
		before.some(
			(o) => o.entity !== BUDGET_ENTITY && !LEAVES_BUDGET_ALONE.has(o.entity),
		)
	);
}

export const isUnresolved = (base: BaseVersion): base is { after: string } =>
	typeof base === "object" && base !== null;

const rowKey = (change: { table: string; id: string }) =>
	`${change.table}:${change.id}`;

/**
 * What an entry takes when the entry before it is acked at `version`: its
 * base, and the version of its `before` row that the acked one wrote (a
 * device-booked row has none until its ack, and the overlay finds the base of
 * a stacked entry by it). Rows are keyed by table and id, and only the row the
 * ack names is stamped: a confirm also books an expense, whose own version the
 * answer does not carry, so it never takes the template's.
 */
export function stampedBy(
	dependent: OutboxEntry,
	acked: OutboxEntry,
	version: string,
): Partial<OutboxEntry> {
	// The one rule for which table an answer's version names is the domain's,
	// shared with the engine's overlay. An envelope edit is queued on its
	// envelope's lane, so its row is the one the lane names.
	const named = rowKey({
		table: ackedTableOf(acked.device?.changes ?? []),
		id: envelopeLaneOf(acked.targetId) ?? acked.targetId,
	});
	const wrote = acked.device?.changes.some((c) => rowKey(c) === named);
	const device = dependent.device && {
		...dependent.device,
		changes: dependent.device.changes.map((c): PendingChange => {
			if (!wrote || !c.before || rowKey(c) !== named) return c;
			// An account's, a category's and an envelope's version is a number on the row, text on the entry.
			const stamp =
				c.table === "accounts" ||
				c.table === "categories" ||
				c.table === "envelopes"
					? Number(version)
					: version;
			return { ...c, before: { ...c.before, version: stamp } } as PendingChange;
		}),
	};
	return { baseVersion: version, ...(device ? { device } : {}) };
}

/** A chain that resolves to nothing is parked, never sent. */
export const chainLost: Partial<OutboxEntry> = {
	state: "conflict",
	lastError: PARKED_CHAIN_LOST,
};

/** An entry as one string: dates and decimals survive the trip (engine-db/serialize). */
export function encodeEntry(entry: OutboxEntry): string {
	const { seq: _seq, device, ...rest } = entry;
	return JSON.stringify({
		...rest,
		...(device ? { device: encodeRow(withoutDeviceText(device)) } : {}),
	});
}

export function decodeEntry(text: string, seq: number): OutboxEntry {
	const stored = JSON.parse(text) as Omit<OutboxEntry, "device"> & {
		device?: string;
	};
	const { device, ...rest } = stored;
	return {
		...rest,
		// Entries written before the counters existed read as zero.
		networkFailures: rest.networkFailures ?? 0,
		serverErrors: rest.serverErrors ?? 0,
		seq,
		...(device ? { device: decodeRow(device) as DeviceBooking } : {}),
	};
}
