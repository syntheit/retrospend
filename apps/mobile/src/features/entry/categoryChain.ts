import type { BookedWrite } from "@retrospend/engine/device";
import type { DeviceWrites } from "@/data/device-engine";

// The one place that says which category entries a write must wait for. An
// expense, a template or any other write that names a category the server has
// not been told of (a create or an edit of it still in the outbox) is not sent
// before that entry and parks with it. The booking names them when it was
// made (`BookedWrite.chainOn`); a write the device could not book (the
// category is parked, so the overlay does not hold it and the booking is
// refused as unknown) asks the phone's lists directly.

/** `{ chainOn }` for an entry that names `categoryId`, or nothing when no entry is in the way. */
export async function chainOnFor(
	writes: Pick<DeviceWrites, "chainOnCategory"> | null | undefined,
	booked: Pick<BookedWrite, "chainOn"> | null,
	categoryId: unknown,
): Promise<{ chainOn: readonly string[] } | Record<string, never>> {
	if (booked) {
		return booked.chainOn && booked.chainOn.length > 0
			? { chainOn: booked.chainOn }
			: {};
	}
	if (!writes || typeof categoryId !== "string") return {};
	const ids = await writes.chainOnCategory(categoryId);
	return ids.length > 0 ? { chainOn: ids } : {};
}
