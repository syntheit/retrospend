import { useSyncExternalStore } from "react";
import { useSession } from "@/auth/session";
import { accountScope } from "@/data/scope";
import { idOf, keySlot } from "./key-holder";
import { protectionState } from "./state";

/**
 * `reading`: what the phone kept is still being read (the splash covers it).
 * `locked`: protection is on and this phone holds no keys, so the unlock
 * screen stands in for the app. An account whose state the phone does not know
 * opens as it always did.
 */
export type Lock = "reading" | "open" | "locked";

export function useLock(): Lock {
	const { state, baseUrl } = useSession();
	const userId = state.status === "signedIn" ? (state.me?.id ?? null) : null;
	const account = baseUrl && userId ? { baseUrl, userId } : null;
	const protection = useSyncExternalStore(protectionState.subscribe, () =>
		account
			? protectionState.peek(accountScope(account.baseUrl, account.userId))
			: "unprotected",
	);
	const keys = useSyncExternalStore(keySlot.subscribe, () =>
		account ? keySlot.status(idOf(account)) : "none",
	);
	if (protection === null) return "reading";
	if (protection !== "protected") return "open";
	if (keys === "unread") return "reading";
	// Keys the server no longer knows still open what the phone holds.
	return keys === "ready" || keys === "keySetChanged" ? "open" : "locked";
}
