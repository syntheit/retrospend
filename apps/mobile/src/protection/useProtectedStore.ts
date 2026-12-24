import type { RetrospendClient } from "@retrospend/api-client";
import { addNetworkStateListener } from "expo-network";
import { useEffect } from "react";
import { AppState } from "react-native";
import type { Outbox } from "@/data/outbox";
import type { AccountStore } from "@/data/store";
import { protectedAccount } from "./lifecycle";

/** Follows the signed-in account: its protected store is open while it can be (lifecycle.ts), and syncs when the app comes back or the network does. */
export function useProtectedStore(
	baseUrl: string | null,
	userId: string | null,
	api: RetrospendClient | null,
	local: { outbox: Outbox; store: AccountStore } | null,
): void {
	useEffect(() => {
		if (!baseUrl || !userId || !api || !local) return;
		const { outbox, store } = local;
		return protectedAccount.attach(
			{ baseUrl, userId, api, outbox, store },
			(again, rest) => {
				const app = AppState.addEventListener("change", (next) => {
					if (next === "active") again();
					if (next === "background") rest();
				});
				const network = addNetworkStateListener((state) => {
					if (state.isInternetReachable) again();
				});
				return () => {
					app.remove();
					network.remove();
				};
			},
		);
	}, [baseUrl, userId, api, local]);
}
