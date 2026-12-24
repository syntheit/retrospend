import type * as Feedback from "@/features/feedback/runtime";
import { createDeviceStore } from "./device-store";
import { appOpenDeps } from "./engine-db/app-deps";
import type { KeyValueStore } from "./store";

// One store for the whole JS context: the screens, the session and the
// background tasks share its connection. Nothing opens until the first call.
const device = createDeviceStore(
	appOpenDeps((what, code) =>
		console.warn(`RetrospendStore: ${what}`, code ?? ""),
	),
	// Only a development build may keep the store in a plain file.
	__DEV__,
	() => {
		// Loaded here because the error log keeps its entries in this store.
		const { getErrorLog } =
			require("@/features/feedback/runtime") as typeof Feedback;
		getErrorLog()
			.record("crash", new Error("Unsent changes on this phone may be lost"))
			.catch(() => undefined);
	},
);

/** The app's store: one encrypted SQLite file on the phone (device-store.ts). */
export const createSqliteStore = (): KeyValueStore => device.store;

export const screenChoices = device.choices;
