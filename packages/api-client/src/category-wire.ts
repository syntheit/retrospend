import type { RetrospendClient } from "./index";
import { accountVersionOf } from "./wealth-wire";

// The wire of the queued category writes: a create under the client id the
// device booked it under (contract 1.18.0) and an edit checked against the
// version the write was based on. The answer's own version is what an ack
// adopts: the device never counts the server's. Here, next to the client, so
// the phone's sender and the server's tests send the same calls.

/** What an outbox entry for these writes holds (the phone's `OutboxEntry` has more). */
export interface CategoryEntry {
	entity: string;
	kind: string;
	targetId: string;
	baseVersion: unknown;
	payload: unknown;
}

/** What the call takes beyond the body: the idempotency key and the abort signal. */
export interface CategoryCallOptions {
	context: { idempotencyKey: string };
	signal: AbortSignal;
}

/** The undo token and the version the answer named for the category. */
export interface CategoryAnswer {
	undo: string;
	version: string;
}

type Body<T> = T extends (input: infer I, ...rest: never[]) => unknown
	? I
	: never;

/** Whether `entry` is one `dispatchCategory` sends. */
export const isCategoryEntry = (
	entry: Pick<CategoryEntry, "entity">,
): boolean => entry.entity === "categories";

/** The category's version as the entry holds it (text), or null when it names none. */
export const categoryVersionOf = accountVersionOf;

/**
 * The fields of a body that each call takes, and nothing else: a create may
 * name `kind`, an edit never does (a category's kind is set when it is made),
 * and an edit names `name` only when its payload does, since a name sent is a
 * rename and moves the version even when it is the same text.
 */
const CREATE_FIELDS = [
	"name",
	"color",
	"icon",
	"kind",
	"excludeByDefault",
] as const;
const EDIT_FIELDS = ["name", "color", "icon", "excludeByDefault"] as const;

function pick(
	payload: Record<string, unknown>,
	fields: readonly string[],
): Record<string, unknown> {
	return Object.fromEntries(
		fields.flatMap((f) => (f in payload ? [[f, payload[f]]] : [])),
	);
}

/**
 * A category create or edit. A create is written under the entry's target id
 * (the entry's own client id is the idempotency key, and a re-based entry has
 * a new one for the same category). An edit names the version the entry was
 * based on (a chained entry took its predecessor's answered version); without
 * one it throws before any request, so an edit is never sent unchecked.
 */
export async function dispatchCategory(
	api: RetrospendClient,
	entry: CategoryEntry,
	options: CategoryCallOptions,
): Promise<CategoryAnswer> {
	const payload = (entry.payload ?? {}) as Record<string, unknown>;
	const id = entry.targetId;
	if (entry.kind === "create") {
		const made = await api.categories.create(
			{ ...pick(payload, CREATE_FIELDS), id } as Body<
				typeof api.categories.create
			>,
			options,
		);
		return { undo: made.undo, version: String(made.version) };
	}
	if (entry.kind !== "update")
		throw new Error(`no ${entry.kind} of categories`);
	const expectedVersion = categoryVersionOf(entry);
	if (expectedVersion === null)
		throw new Error("A category edit needs the version it read");
	const written = await api.categories.update(
		{ ...pick(payload, EDIT_FIELDS), id, expectedVersion } as Body<
			typeof api.categories.update
		>,
		options,
	);
	return { undo: written.undo, version: String(written.version) };
}
