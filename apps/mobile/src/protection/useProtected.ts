import { useSyncExternalStore } from "react";
import { useSession } from "@/auth/session";
import { accountScope } from "@/data/scope";
import { type Protection, protectionState } from "./state";

/** What this phone knows of the signed-in account; null for nothing yet, or nobody. */
function useKnown(): Protection | null {
	const { state, baseUrl } = useSession();
	const userId = state.status === "signedIn" ? (state.me?.id ?? null) : null;
	const scope = baseUrl && userId ? accountScope(baseUrl, userId) : null;
	return useSyncExternalStore(protectionState.subscribe, () =>
		scope === null ? null : protectionState.peek(scope),
	);
}

/** Whether this phone knows the signed-in account to be protected. */
export const useProtected = (): boolean => useKnown() === "protected";

/** Whether it is not known to be unprotected: for what cannot be taken back (state.ts, `unknown`). */
export const useMayBeProtected = (): boolean => useKnown() !== "unprotected";
