import { useNetworkState } from "expo-network";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import { useSession } from "@/auth/session";
import { runPoster } from "@/features/recurring/poster";
import { startPosterTask } from "@/features/recurring/posterTask";
import { protectionState } from "@/protection/state";
import type { DeviceReads } from "./device-engine";
import { deviceEngineModule } from "./deviceEngineModule";
import { accountScope } from "./scope";

/**
 * The engine of an account known to have no protection. A protected one is
 * answered by the server's own code (packages/device-server), so there is no
 * overlay, comparison, pull or poster for it.
 */
function useEngine() {
	const { api, local, state, baseUrl } = useSession();
	const userId = state.status === "signedIn" ? (state.me?.id ?? null) : null;
	const outbox = local?.outbox;
	const protection = useSyncExternalStore(protectionState.subscribe, () =>
		baseUrl && userId
			? protectionState.peek(accountScope(baseUrl, userId))
			: "unprotected",
	);
	const engine = useMemo(() => {
		const module = deviceEngineModule();
		return module && api && userId && protection === "unprotected"
			? module.engineFor(api, userId, baseUrl, undefined, outbox)
			: null;
	}, [api, userId, baseUrl, outbox, protection]);
	// One that was running when protection came on ends here.
	useEffect(() => {
		if (api && protection === "protected")
			void deviceEngineModule()
				?.releaseEngine(api)
				.catch(() => undefined);
	}, [api, protection]);
	return engine;
}

/** What Home and Budget compare their server figures against, or null when the flag is off or nobody is signed in. */
export function useDeviceReads(): DeviceReads | null {
	return useEngine();
}

/**
 * Keeps the device's rows current: a pull when someone signs in and when the
 * app comes back to the foreground after a minute, never offline. After each
 * pull settles (or fails) the poster runs once, so it plans over the rows the
 * pull left; it also arms the Android background task for this account.
 */
export function useDevicePull(): void {
	const { api, local, state, baseUrl } = useSession();
	const engine = useEngine();
	const online = useNetworkState().isInternetReachable !== false;
	const meId = state.status === "signedIn" ? (state.me?.id ?? null) : null;
	const outbox = local?.outbox;
	useEffect(() => {
		if (!engine || !online) return;
		const run = new AbortController();
		const pullThenPost = () =>
			engine
				.pullIfStale()
				.catch(() => undefined)
				.then(() =>
					api && outbox && !run.signal.aborted
						? runPoster({ api, outbox, signal: run.signal })
						: undefined,
				)
				.catch(() => undefined);
		void pullThenPost();
		const subscription = AppState.addEventListener("change", (next) => {
			if (next === "active") void pullThenPost();
		});
		return () => {
			run.abort();
			subscription.remove();
		};
	}, [engine, online, api, outbox]);
	useEffect(() => {
		if (engine && baseUrl && meId)
			void startPosterTask({ baseUrl, meId }).catch(() => undefined);
	}, [engine, baseUrl, meId]);
}
