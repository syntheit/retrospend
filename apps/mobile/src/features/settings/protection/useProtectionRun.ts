import { useMemo, useSyncExternalStore } from "react";
import { useSession } from "@/auth/session";
import { withTimeout } from "@/auth/sign-in-secret";
import { accountScope } from "@/data/scope";
import { useLifecycle } from "@/protection/lifecycle-context";
import { readBackProtection } from "@/protection/state";
import { protectionRun, type RunDeps } from "./run";

/** The signed-in account's run, and what it needs to start one (null without the wiring). */
export function useProtectionRun() {
	const { api, baseUrl, state } = useSession();
	const lifecycle = useLifecycle();
	const meId = state.status === "signedIn" ? state.me?.id : undefined;
	const scope = baseUrl && meId ? accountScope(baseUrl, meId) : null;
	const run = useSyncExternalStore(protectionRun.subscribe, () =>
		protectionRun.get(scope),
	);
	const doubt = useSyncExternalStore(protectionRun.subscribe, () =>
		protectionRun.getDoubt(scope),
	);
	const choice = useSyncExternalStore(protectionRun.subscribe, () =>
		protectionRun.getChoice(scope),
	);
	const deps = useMemo<RunDeps | null>(
		() =>
			lifecycle && scope && api
				? {
						lifecycle,
						readBack: (failed) =>
							readBackProtection(scope, () =>
								withTimeout((o) => api.platform.me(undefined, o)).catch(
									(error: unknown) => {
										failed?.(error);
										throw error;
									},
								),
							),
					}
				: null,
		[lifecycle, scope, api],
	);
	return { scope, run, doubt, choice, deps };
}
