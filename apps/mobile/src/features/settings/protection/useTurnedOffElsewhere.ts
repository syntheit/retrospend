import { useCallback, useSyncExternalStore } from "react";
import { useLifecycle, type WayOut } from "@/protection/lifecycle-context";

/** One fact of it at a time, so that a store that answers a new object each time changes nothing. */
function useElsewhere<K extends "unsent" | "way">(key: K) {
	const lifecycle = useLifecycle();
	const wired = lifecycle?.sendOn ? lifecycle : null;
	const subscribe = useCallback(
		(tell: () => void) => wired?.subscribe(tell) ?? (() => undefined),
		[wired],
	);
	return useSyncExternalStore(
		subscribe,
		() => wired?.turnedOffElsewhere?.()?.[key] ?? null,
	);
}

/**
 * The changes never sent while the server says OFF and this phone still holds
 * the account as protected (0 or more), and null when that is not so. Null too
 * until the wiring can also send them: then nothing shows.
 */
export const useTurnedOffElsewhere = (): number | null =>
	useElsewhere("unsent");

/** What the person can do about it here; null as above. */
export const useWayOut = (): WayOut | null => useElsewhere("way");
