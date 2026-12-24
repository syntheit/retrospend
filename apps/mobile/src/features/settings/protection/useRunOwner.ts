import { useEffect } from "react";
import { accountScope } from "@/data/scope";
import { protectionRun } from "./run";

/**
 * Keeps the run the signed-in account's. It follows the session, not the
 * sign-out button (which also drops the run outright), like the keys
 * (protection/useKeyUpkeep.ts): a session the server ended and another account
 * end here too. Nothing changes while the session or the profile is still
 * being read.
 */
export function useRunOwner(
	baseUrl: string | null,
	status: "loading" | "notReady" | "signedOut" | "signedIn",
	userId: string | null,
): void {
	useEffect(() => {
		if (status === "signedOut") protectionRun.keepOnly(null);
		if (status === "signedIn" && baseUrl && userId)
			protectionRun.keepOnly(accountScope(baseUrl, userId));
	}, [baseUrl, status, userId]);
}
