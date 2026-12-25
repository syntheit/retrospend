import { Platform } from "react-native";
import type * as Feedback from "@/features/feedback/runtime";
import { createPhoneStore, type StoreLoss } from "./device-store";
import { appOpenDeps } from "./engine-db/app-deps";
import { listExpoFiles, renameExpoFile } from "./engine-db/expo-driver";
import { createScreenChoices } from "./screen-choices";

const LOSSES: Record<StoreLoss, string> = {
	key: "Unsent changes on this phone may be lost",
	value: "A value saved on this phone can not be read",
};

/**
 * The app's own store (device-store.ts): one for the whole JS context, so the
 * screens, the session and the background tasks share its connections. Nothing
 * opens until the first call.
 */
export const phoneStore = createPhoneStore(
	{
		...appOpenDeps((what, code) =>
			console.warn(`RetrospendStore: ${what}`, code ?? ""),
		),
		listFiles: listExpoFiles,
		renameFile: renameExpoFile,
	},
	{
		allowPlain: __DEV__,
		missingIsGone: Platform.OS === "ios",
		report: (loss) => {
			// Loaded here because the error log keeps its entries in this store.
			const { getErrorLog } =
				require("@/features/feedback/runtime") as typeof Feedback;
			getErrorLog()
				.record("crash", new Error(LOSSES[loss]))
				.catch(() => undefined);
		},
	},
);

export const {
	device: deviceStore,
	accountStore,
	signedInAccount,
} = phoneStore;

export const screenChoices = createScreenChoices();
