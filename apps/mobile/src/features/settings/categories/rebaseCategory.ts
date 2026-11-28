import type { RetrospendClient } from "@retrospend/api-client";
import { CATEGORY_EDIT_FIELDS } from "@retrospend/api-contract/categories";
import type { CategoryOp } from "@retrospend/engine/device";
import type { DeviceWrites } from "@/data/device-engine";
import { newClientId } from "@/data/ids";
import type { Outbox, OutboxEntry } from "@/data/outbox";
import type { PreviewDto } from "@/features/entry/preview";
import { deviceOf, exclusive } from "@/features/entry/queue";
import { PARKED_NAME_TAKEN } from "@/features/entry/send";

// Try again on a parked category edit that met another device's change
// (category_changed): the same named fields are saved again over the category
// as the last pull left it, a new write under a new key, checked against the
// pulled version and previewed before it is sent. An edit names only what the
// person changed, so nothing the other device changed is put back.
//
// A category write the server refused for its name (a plain conflict) has a
// way out of its own: a new name, saved under a new key for the same category.
// A create keeps its id; an edit keeps the version it was based on.

type Edit = Extract<CategoryOp, { kind: "categoryUpdate" }>;

export interface CategoryRebasePlan {
	op: Edit;
	/** The pulled version the new write is checked against. */
	version: number;
	/** What the new entry sends: the fields the edit names. */
	payload: Record<string, unknown>;
}

/** The fields an entry's payload names (never `kind`, never a version). */
function namedBy(entry: OutboxEntry): Record<string, unknown> {
	const p = (entry.payload ?? {}) as Record<string, unknown>;
	return Object.fromEntries(
		CATEGORY_EDIT_FIELDS.flatMap((f) => (f in p ? [[f, p[f]]] : [])),
	);
}

/** What Try again would save, or null when it cannot be read: not a parked category edit, or the category is not in the pulled store (or has no version). */
export async function planCategoryRebase(input: {
	outbox: Outbox;
	writes: DeviceWrites;
	clientId: string;
}): Promise<CategoryRebasePlan | null> {
	const entry = (await input.outbox.all()).find(
		(e) => e.clientId === input.clientId,
	);
	if (
		entry?.state !== "conflict" ||
		entry.entity !== "categories" ||
		entry.kind !== "update"
	)
		return null;
	const seen = await input.writes.storedCategory(entry.targetId);
	if (!seen) return null;
	const fields = namedBy(entry);
	if (Object.keys(fields).length === 0) return null;
	return {
		op: {
			kind: "categoryUpdate",
			body: { id: entry.targetId, ...fields } as Edit["body"],
		},
		version: seen.version,
		payload: { id: entry.targetId, ...fields },
	};
}

/** The server's dry run of the re-based write, against the pulled version. */
export function previewCategoryRebase(
	api: RetrospendClient,
	plan: CategoryRebasePlan,
	options: { signal: AbortSignal },
): Promise<PreviewDto> {
	return api.categories.previewUpdate(
		{
			...plan.payload,
			id: plan.op.body.id,
			expectedVersion: plan.version,
		} as Parameters<RetrospendClient["categories"]["previewUpdate"]>[0],
		options,
	) as Promise<PreviewDto>;
}

/**
 * Swaps the parked entry for the re-based one: a fresh `clientId`, the same
 * category, the pulled version as its base, and the device's booking of it.
 * Null when the entry is not parked any more, or the device refuses the
 * booking (a name it already holds): nothing is swapped on a guess.
 */
export function commitCategoryRebase(input: {
	outbox: Outbox;
	writes: DeviceWrites;
	clientId: string;
	plan: CategoryRebasePlan;
}): Promise<string | null> {
	const { outbox, writes, clientId, plan } = input;
	return exclusive(outbox, async () => {
		const old = (await outbox.all()).find((e) => e.clientId === clientId);
		if (old?.state !== "conflict") return null;
		const booked = await writes.book(plan.op);
		if (!booked) return null;
		const next = newClientId();
		// The name the row shows stays on the new entry; it is never sent.
		const title = (old.payload as { title?: unknown } | null)?.title;
		await outbox.replace(clientId, {
			clientId: next,
			entity: old.entity,
			kind: old.kind,
			targetId: old.targetId,
			baseVersion: String(plan.version),
			payload:
				typeof title === "string" ? { ...plan.payload, title } : plan.payload,
			device: deviceOf(booked),
		});
		await writes.refresh().catch(() => undefined);
		return next;
	});
}

/**
 * What Try again offers for a parked category edit: the server's dry run of
 * the re-based write, and the save that swaps the entry and sends it (`done`
 * flushes and says whether the server took it). Null when it cannot be
 * previewed: nothing is sent unseen.
 */
export async function categoryOffer(input: {
	outbox: Outbox;
	api: RetrospendClient;
	writes: DeviceWrites;
	clientId: string;
	options: { signal: AbortSignal };
	done: (next: string) => Promise<boolean>;
}) {
	const { outbox, api, writes, clientId, options } = input;
	const plan = await planCategoryRebase({ outbox, writes, clientId });
	if (!plan) return null;
	const diff = await previewCategoryRebase(api, plan, options);
	return {
		kind: "update" as const,
		diff,
		save: async () => {
			const next = await commitCategoryRebase({
				outbox,
				writes,
				clientId,
				plan,
			});
			return next ? input.done(next) : false;
		},
	};
}

export type RenameResult =
	| { status: "renamed"; clientId: string }
	/** Not a parked write the server refused for its name. */
	| { status: "not_parked" }
	/** The device refuses the new name too (a name it holds), or has no version to base an edit on. */
	| { status: "refused" };

/**
 * The way out of a name taken: the same write under a new name, saved as a new
 * entry for the same category. A create keeps its id; an edit keeps the
 * version it was based on (or the pulled one, when it was chained). What waited
 * for the old entry waits for the new one and goes back in line.
 */
export function renameParkedCategory(input: {
	outbox: Outbox;
	writes: DeviceWrites;
	clientId: string;
	name: string;
}): Promise<RenameResult> {
	const { outbox, writes, clientId, name } = input;
	return exclusive(outbox, async (): Promise<RenameResult> => {
		const old = (await outbox.all()).find((e) => e.clientId === clientId);
		if (
			old?.state !== "conflict" ||
			old.entity !== "categories" ||
			old.lastError !== PARKED_NAME_TAKEN
		)
			return { status: "not_parked" };
		const id = old.targetId;
		const kept = (old.payload ?? {}) as Record<string, unknown>;
		// The row is called by its new name now; the title is never sent.
		const payload = {
			...kept,
			name,
			...("title" in kept ? { title: name } : {}),
		};
		let baseVersion = old.baseVersion;
		let op: CategoryOp;
		if (old.kind === "create") {
			op = {
				kind: "categoryCreate",
				body: payload as unknown as Extract<
					CategoryOp,
					{ kind: "categoryCreate" }
				>["body"],
			};
		} else {
			if (typeof baseVersion !== "string") {
				const seen = await writes.storedCategory(id);
				if (!seen) return { status: "refused" };
				baseVersion = String(seen.version);
			}
			op = { kind: "categoryUpdate", body: payload as Edit["body"] };
		}
		const booked = await writes.book(op);
		if (!booked) return { status: "refused" };
		const next = newClientId();
		await outbox.replace(clientId, {
			clientId: next,
			entity: old.entity,
			kind: old.kind,
			targetId: id,
			baseVersion,
			payload,
			device: deviceOf(booked),
		});
		await writes.refresh().catch(() => undefined);
		return { status: "renamed", clientId: next };
	});
}
