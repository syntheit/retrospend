import type { RetrospendClient } from "@retrospend/api-client";
import { useEffect } from "react";
import { AppState } from "react-native";
import { accountScope } from "@/data/scope";
import { idOf, keySlot } from "./key-holder";
import { protectionState } from "./state";

/**
 * Keeps the phone's keys the signed-in account's. It follows the session, not
 * the sign-out button, like the engine's sweep (engine-db/useEngineSweep.ts):
 * a session the server ended, another account and the leftovers of
 * an earlier install all end in one of the states below. Nothing is touched
 * while the session or the profile is still being read. The sign-out button and
 * a reinstall also wipe outright (session.tsx): this sweep spares keys whose
 * set the server lost.
 *
 * Signed in, it reads what the phone kept (the last protection answer, the
 * keys) and asks the server whether the key set is still the one held. Keys the
 * keystore could not hand over are asked for again when the app comes back.
 */
export function useKeyUpkeep(
	baseUrl: string | null,
	status: "loading" | "notReady" | "signedOut" | "signedIn",
	userId: string | null,
	api: RetrospendClient | null,
): void {
	useEffect(() => {
		if (status === "loading" || status === "notReady") return;
		if (status === "signedOut") {
			void keySlot.keepOnly(null);
			return;
		}
		if (!baseUrl || !userId) return;
		const account = { baseUrl, userId };
		const id = idOf(account);
		const read = async () => {
			await keySlot.load(id);
			if (api) await keySlot.verify(account, api.protection);
		};
		void keySlot.keepOnly(id);
		void protectionState.load(accountScope(baseUrl, userId));
		void read();
		const back = AppState.addEventListener("change", (next) => {
			if (next === "active" && keySlot.status(id) === "unreadable") void read();
		});
		return () => back.remove();
	}, [baseUrl, status, userId, api]);
}
