import type { RetrospendClient } from "@retrospend/api-client";
import type { KeyValueStore } from "@/data/store";
import { apns } from "./apns";
import { startPolling, stopPolling } from "./background";
import { createEnabledStore, type PushEnabled, pushScope } from "./enabled";
import { createFeedState } from "./feed";
import { PUSH_CHANNELS } from "./kinds";
import { local } from "./local";
import {
	createRegistrationStore,
	type DeviceInfo,
	syncRegistration,
	unregister,
} from "./registration";
import { channelDefs, makeTranslator } from "./texts";

// Turning Push on and off for this phone, and keeping it on across launches.
// Plain functions over an injected store and API so the order of the steps
// (permission, then token, then server, then the switch) can be tested.

export type EnableResult = "on" | "denied" | "unavailable";

export interface PushControl {
	/** Whether this phone can receive anything: iOS (APNs) or Android (local). */
	supported: boolean;
	permission(): Promise<"granted" | "denied" | "undetermined">;
	enable(): Promise<EnableResult>;
	/** Off, here and, with an api, on the server: the switch, and a session that ends. */
	disable(): Promise<void>;
	/** App start and resume: re-register (iOS) or restart the poll (Android). */
	refresh(): Promise<void>;
	/** A new APNs token arrived: register it when Push is on. */
	registerToken(token: string): Promise<void>;
}

export function createPushControl(args: {
	/** The account's own durable store: Push is on or off for one account. */
	store: KeyValueStore;
	api: Pick<RetrospendClient, "push"> | null;
	who: PushEnabled;
	sandbox: boolean;
	device?: DeviceInfo;
	/** Whether that account is the one signed in now: a request leaves with whoever's token is there. */
	isCurrent(): Promise<boolean>;
}): PushControl {
	const { store, api, who, sandbox, device, isCurrent } = args;
	const scope = pushScope(who);
	const enabled = createEnabledStore(store);
	const registration = createRegistrationStore(store, scope);
	const feed = createFeedState(store, scope);

	/** The system may have taken its time over the token: false when the account is not signed in any more. */
	async function register(token: string): Promise<boolean> {
		if (!api || !(await isCurrent())) return false;
		await syncRegistration({
			api: api.push,
			store: registration,
			token,
			sandbox,
			device,
		});
		return true;
	}

	return {
		supported: apns.supported || local.supported,
		permission: async () =>
			apns.supported
				? apns.permission()
				: local.enabled()
					? "granted"
					: "undetermined",
		async enable() {
			if (apns.supported) {
				if ((await apns.requestPermission()) !== "granted") return "denied";
				const token = await apns.deviceToken();
				if (!token) return "unavailable";
				await apns.setupCategories([...PUSH_CHANNELS]);
				if (!(await register(token))) return "unavailable";
			} else if (local.supported) {
				if (!(await local.requestPermission())) return "denied";
				local.ensureChannels(channelDefs(makeTranslator()));
				await startPolling();
			} else {
				return "unavailable";
			}
			await enabled.set(who);
			return "on";
		},
		async disable() {
			await unregister({ api: api?.push ?? null, store: registration });
			await Promise.all([
				enabled.clear(),
				feed.clear(),
				// The reminders this phone set for itself.
				apns.schedule([]).catch(() => undefined),
				stopPolling().catch(() => undefined),
			]);
		},
		async refresh() {
			if (!(await enabled.get())) return;
			if (apns.supported) {
				if ((await apns.permission()) !== "granted") return;
				await apns.setupCategories([...PUSH_CHANNELS]);
				const token = await apns.deviceToken();
				// Push may have been turned off meanwhile.
				if (token && (await enabled.get())) await register(token);
			} else if (local.supported && local.enabled()) {
				local.ensureChannels(channelDefs(makeTranslator()));
				await startPolling();
			}
		},
		async registerToken(token) {
			if (await enabled.get()) await register(token);
		},
	};
}
