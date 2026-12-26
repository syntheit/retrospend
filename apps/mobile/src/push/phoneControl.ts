import Constants from "expo-constants";
import { Platform } from "react-native";
import { phoneStore } from "@/data/sqlite-store";
import { createPushControl, type PushControl } from "./control";
import type { PushEnabled } from "./enabled";

/** Whether this account is the one signed in on this phone now. */
export async function isSignedIn({
	baseUrl,
	meId,
}: PushEnabled): Promise<boolean> {
	const now = await phoneStore.signedInAs();
	return now?.baseUrl === baseUrl && now.meId === meId;
}

/** Push for an account on this very phone: what this build says of itself goes with the registration. */
export const phoneControl = (
	account: Pick<
		Parameters<typeof createPushControl>[0],
		"store" | "api" | "who"
	>,
): PushControl =>
	createPushControl({
		...account,
		isCurrent: () => isSignedIn(account.who),
		// Which APNs host this build's tokens belong to (app.config.ts).
		sandbox: Constants.expoConfig?.extra?.apnsSandbox === true,
		device: {
			appVersion: Constants.expoConfig?.version,
			deviceName: Platform.OS === "ios" && Platform.isPad ? "iPad" : undefined,
		},
	});
