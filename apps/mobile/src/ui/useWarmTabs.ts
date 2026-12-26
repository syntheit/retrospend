import { router } from "expo-router";
import { useEffect } from "react";
import { ifRouter } from "@/layout/ifRouter";

// The tabs the first screen does not open: mounted hidden once the launch has
// settled, so a first visit swaps an already built screen (a fresh mount cost
// the first tap on each tab about 100 ms more than a return to it).
const WARM_TABS = ["/activity", "/budget", "/wealth", "/people"] as const;
export const WARM_AFTER_MS = 1500;
export const WARM_GAP_MS = 500;

/**
 * Mounts the other tabs one at a time, when the JS thread is idle. Android
 * may replace the activity meanwhile, leaving no router for a moment.
 */
export function useWarmTabs(): void {
	useEffect(() => {
		const timers: ReturnType<typeof setTimeout>[] = [];
		const handles: number[] = [];
		WARM_TABS.forEach((href, index) => {
			timers.push(
				setTimeout(
					() => {
						handles.push(
							requestIdleCallback(() =>
								ifRouter(() => router.prefetch(href as never)),
							),
						);
					},
					WARM_AFTER_MS + index * WARM_GAP_MS,
				),
			);
		});
		return () => {
			for (const timer of timers) clearTimeout(timer);
			for (const handle of handles) cancelIdleCallback(handle);
		};
	}, []);
}
