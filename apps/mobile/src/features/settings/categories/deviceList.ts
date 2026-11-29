import { useEffect, useMemo, useRef } from "react";
import { subscribeEntryChanges } from "@/features/entry/events";
import type { CategoryDevice } from "./deviceCategories";
import { categoriesWithDevice, useDeviceView } from "./deviceView";
import type { Category } from "./source";

// The Categories list under both switches: the listed rows with the device's
// view over them (see `deviceView.ts`, the one owner of what the phone shows).

/**
 * The list the screen shows: the listed rows, with the device's view over them
 * while `device` is there (both switches on); `listed` as it is otherwise, or
 * while the device cannot be read. Read again when the list moves and on every
 * change of the outbox (a write queued, sent, acked or undone), and the list
 * itself is asked for again then, so an ack's new version arrives with it.
 */
export function useDeviceCategories(
	listed: Category[] | null,
	device: CategoryDevice | null,
	reload: () => Promise<void>,
): Category[] | null {
	const latest = useRef({ device, reload });
	latest.current = { device, reload };
	useEffect(
		() =>
			subscribeEntryChanges(() => {
				if (latest.current.device) void latest.current.reload();
			}),
		[],
	);
	const view = useDeviceView(listed, device);
	return useMemo(
		() => (listed && view ? categoriesWithDevice(listed, view) : listed),
		[listed, view],
	);
}
