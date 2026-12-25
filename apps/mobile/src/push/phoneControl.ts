import Constants from "expo-constants";
import { Platform } from "react-native";
import { phoneStore } from "@/data/sqlite-store";
import { createPushControl, type PushControl } from "./control";

/** Push for an account on this very phone: what this build says of itself goes with the registration. */
export const phoneControl = (
	account: Pick<
		Parameters<typeof createPushControl>[0],
		"store" | "api" | "who"
	>,
): PushControl =>
	createPushControl({
		...account,
		isCurrent: async () => {
			const now = await phoneStore.signedInAs();
			const { baseUrl, meId } = account.who;
			return now?.baseUrl === baseUrl && now.meId === meId;
		},
		// Which APNs host this build's tokens belong to (app.config.ts).
		sandbox: Constants.expoConfig?.extra?.apnsSandbox === true,
		device: {
			appVersion: Constants.expoConfig?.version,
			deviceName: Platform.OS === "ios" && Platform.isPad ? "iPad" : undefined,
		},
	});
