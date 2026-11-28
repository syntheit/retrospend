import { useCallback } from "react";
import { useSession } from "@/auth/session";
import { deviceWrites } from "@/data/deviceWrites";
import { useSettleToast } from "@/features/recurring/useSettle";
import { useServerWritesFlag } from "@/features/write/useServerWritesFlag";
import { cachedCategoryWrites, categoryWritesOn } from "./categoryFlag";
import {
	type CategoryAnswer,
	type CategoryDevice,
	undoCategoryOnDevice,
} from "./deviceCategories";

// What the category sheets need to write through the phone's outbox: the
// device (the dev flag, the engine and the server's word on categoryWrites;
// any one missing and the sheet writes online as it always did) and the toast
// that ends a write.

const CATEGORY_FLAG = { cached: cachedCategoryWrites, ask: categoryWritesOn };

/**
 * The device's write side for category writes, or null: the dev flag is off,
 * no engine runs yet, nothing is signed in, or the server does not say it
 * takes them. Asked afresh on each opening (the last answer first, so an
 * offline phone decides at once, and the server's answer over it).
 */
export function useCategoryDevice(active: boolean): CategoryDevice | null {
	const { api, local } = useSession();
	const writes = api ? deviceWrites(api) : null;
	const on = useServerWritesFlag(active, CATEGORY_FLAG);
	return api && local && writes && on
		? { api, outbox: local.outbox, writes, categoryWrites: true }
		: null;
}

/**
 * Ends a write the device answered: the toast with Undo while it can be taken
 * back (`undoCategoryOnDevice`, which refuses while anything waits on the
 * category), or a sentence for a write it did not queue. A refusal is the
 * caller's to show where it was typed (a name on its field), not a toast. Nothing to say for an
 * edit that named nothing new.
 */
export function useCategoryEnd() {
	const settled = useSettleToast();
	return useCallback(
		(
			answer: Exclude<
				CategoryAnswer,
				{ settled: "online" } | { settled: "refused" }
			>,
			done: {
				device: CategoryDevice;
				title: string;
				/** The sentence for a write the server has. */
				message: string;
				onChanged: () => void;
			},
		) => {
			if (answer.settled === "unchanged") return;
			settled(answer, {
				device: done.device,
				title: done.title,
				synced: done.message,
				onChanged: done.onChanged,
				undo: (clientId) =>
					undoCategoryOnDevice({ device: done.device, clientId }),
			});
		},
		[settled],
	);
}
