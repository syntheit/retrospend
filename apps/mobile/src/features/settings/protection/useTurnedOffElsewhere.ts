import { useCallback, useSyncExternalStore } from "react";
import { useLifecycle } from "@/protection/lifecycle-context";

/**
 * The changes never sent while the server says OFF and this phone still holds
 * the account as protected (0 or more), and null when that is not so. Null too
 * until the wiring can also send them: then nothing shows.
 */
export function useTurnedOffElsewhere(): number | null {
	const lifecycle = useLifecycle();
	const wired = lifecycle?.sendOn ? lifecycle : null;
	const subscribe = useCallback(
		(tell: () => void) => wired?.subscribe(tell) ?? (() => undefined),
		[wired],
	);
	return useSyncExternalStore(
		subscribe,
		() => wired?.turnedOffElsewhere?.()?.unsent ?? null,
	);
}
