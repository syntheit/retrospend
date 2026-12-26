import { useEffect, useSyncExternalStore } from "react";
import { accountScope } from "@/data/scope";
import { useTheme } from "@/theme";
import { holdCover } from "./app-cover";
import { protectionState } from "./state";

/**
 * Keeps the app's screens out of the picture the system keeps for the app
 * switcher while the signed-in account is protected: that picture is outside the
 * encrypted store (threat-model.md 4.4). The native side does it, in the
 * background only, so nothing is ever drawn over the app in front. An account
 * without protection holds it only while a secret is on screen
 * (useSecretCover.ts).
 */
export function useAppCover(
	baseUrl: string | null,
	userId: string | null,
): void {
	const scope = baseUrl && userId ? accountScope(baseUrl, userId) : null;
	const isProtected = useSyncExternalStore(
		protectionState.subscribe,
		() => scope !== null && protectionState.peek(scope) === "protected",
	);
	const { bg } = useTheme().color;
	useEffect(() => {
		if (isProtected) return holdCover(bg, false);
	}, [isProtected, bg]);
}
