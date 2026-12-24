import type * as Feedback from "@/features/feedback/runtime";
import { RetrospendNotify } from "../../modules/notify";
import { createDeviceStore, type StoreLoss } from "./device-store";
import { appOpenDeps } from "./engine-db/app-deps";
import type { KeyValueStore } from "./store";

const LOSSES: Record<StoreLoss, string> = {
	key: "Unsent changes on this phone may be lost",
	value: "A value saved on this phone can not be read",
};

// One store for the whole JS context: the screens, the session and the
// background tasks share its connections. Nothing opens until the first call.
const device = createDeviceStore(
	appOpenDeps((what, code) =>
		console.warn(`RetrospendStore: ${what}`, code ?? ""),
	),
	{
		allowPlain: __DEV__,
		// Android may end a JS context and start another in one process. On iOS
		// the context lives as long as the process does.
		process:
			RetrospendNotify?.processId() ?? Math.floor(Math.random() * 2 ** 31),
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

/** The app's store: two encrypted SQLite files on the phone (device-store.ts). */
export const createSqliteStore = (): KeyValueStore => device.store;

export const screenChoices = device.choices;

export const forgetPlainStore = device.forgetPlain;

export const checkStore = device.check;

export const wipeStore = device.wipe;
