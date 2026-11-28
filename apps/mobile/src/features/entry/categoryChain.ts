import type { BookedWrite } from "@retrospend/engine/device";
import type { DeviceWrites } from "@/data/device-engine";
import type { Outbox } from "@/data/outbox";

// The one place that says which category entries a write must wait for. An
// expense, a template or any other write that names a category the server has
// not been told of (a create or an edit of it still in the outbox, open or
// parked) is not sent before that entry and parks with it.
//
// The outbox's own entries are the base and need no engine, so a write saved
// before the engine is up (app start, a disposed engine) still waits. When the
// engine answers too (the booking's `chainOn`, or its read of the phone's
// lists when the booking was refused: a parked category is out of the
// overlay), both are used: an entry either one names is waited for, so a
// disagreement can only hold a write back, never let it jump ahead.

/** The client ids of the category entries still in the outbox whose target is `categoryId`, oldest first. */
export async function categoryEntriesIn(
	outbox: Pick<Outbox, "all">,
	categoryId: string,
): Promise<string[]> {
	return (await outbox.all())
		.filter((e) => e.entity === "categories" && e.targetId === categoryId)
		.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
		.map((e) => e.clientId);
}

/** `{ chainOn }` for a write that names `categoryId`, or nothing when no entry is in the way. */
export async function chainOnFor(
	outbox: Pick<Outbox, "all">,
	writes: Pick<DeviceWrites, "chainOnCategory"> | null | undefined,
	booked: Pick<BookedWrite, "chainOn"> | null,
	categoryId: unknown,
): Promise<{ chainOn: readonly string[] } | Record<string, never>> {
	if (typeof categoryId !== "string") return {};
	const own = await categoryEntriesIn(outbox, categoryId);
	const engine =
		booked?.chainOn ??
		(booked || !writes ? [] : await writes.chainOnCategory(categoryId));
	const ids = [...new Set([...own, ...engine])];
	return ids.length > 0 ? { chainOn: ids } : {};
}
