import { useSyncExternalStore } from "react";
import { useSession } from "@/auth/session";
import { accountScope } from "@/data/scope";
import { protectionState } from "./state";

/** Whether this phone knows the signed-in account to be protected. */
export function useProtected(): boolean {
	const { state, baseUrl } = useSession();
	const userId = state.status === "signedIn" ? (state.me?.id ?? null) : null;
	const scope = baseUrl && userId ? accountScope(baseUrl, userId) : null;
	return useSyncExternalStore(
		protectionState.subscribe,
		() => scope !== null && protectionState.peek(scope) === "protected",
	);
}
