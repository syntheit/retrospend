import { PermissionsAndroid, Platform } from "react-native";
import { behindAnother } from "@/protection/app-cover";
import { RetrospendNotify } from "../../modules/notify";
import type { Local } from "./platform";

/** Android: local notifications through the app's own native module. */
export const local: Local = {
	supported: RetrospendNotify !== null,
	ensureChannels: (channels) => RetrospendNotify?.ensureChannels(channels),
	enabled: () => RetrospendNotify?.enabled() ?? false,
	async requestPermission() {
		// Below Android 13 notifications need no runtime permission.
		if (Platform.OS === "android" && Number(Platform.Version) >= 33) {
			const NOTIFY = "android.permission.POST_NOTIFICATIONS";
			// Whether there is anything to ask comes first: a question covers the app.
			const answer = (await PermissionsAndroid.check(NOTIFY))
				? PermissionsAndroid.RESULTS.GRANTED
				: await behindAnother(() => PermissionsAndroid.request(NOTIFY));
			if (answer !== PermissionsAndroid.RESULTS.GRANTED) return false;
		}
		return RetrospendNotify?.enabled() ?? false;
	},
	post: (notification) => RetrospendNotify?.post({ ...notification }),
	dismissShown: () => RetrospendNotify?.dismissAll(),
};
