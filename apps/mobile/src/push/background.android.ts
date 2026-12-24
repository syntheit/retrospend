import * as BackgroundTask from "expo-background-task";
import * as TaskManager from "expo-task-manager";
import { createAccountApi } from "@/auth/account-api";
import { ME_CACHE } from "@/auth/restore";
import { createReadCache } from "@/data/cache";
import { createOutbox } from "@/data/outbox";
import { createSqliteStore } from "@/data/sqlite-store";
import { protectedAccount } from "@/protection/lifecycle";
import { protectionState } from "@/protection/state";
import { createEnabledStore, pushScope } from "./enabled";
import { createFeedState, type Poll, pollFeed } from "./feed";
import { local } from "./local";
import { runPoll } from "./runPoll";
import { channelDefs, makeTranslator, postFor } from "./texts";

// Android without Google services: WorkManager (through expo-background-task)
// wakes the app about every 15 minutes, the minimum Android allows, and the
// task polls the feeds and posts local notifications. Android may run it
// later when the phone is dozing; the cursor makes a late run catch up.

export const POLL_TASK = "retrospend.push.poll";

const store = createSqliteStore();
const enabledStore = createEnabledStore(store);

TaskManager.defineTask(POLL_TASK, async () => {
	try {
		const posted = await runPoll({
			enabled: () => enabledStore.get(),
			signedInAs: async (baseUrl) => {
				// The session writes the profile on every sign-in and clears it on
				// every sign-out or ended session.
				const me = await createReadCache(store, baseUrl).read<{ id: string }>(
					ME_CACHE.name,
					ME_CACHE.schema,
				);
				return me?.data.id ?? null;
			},
			forget: async (enabled) => {
				await Promise.all([
					enabledStore.clear(),
					createFeedState(store, pushScope(enabled)).clear(),
					stopPolling().catch(() => undefined),
				]);
			},
			async poll(enabled) {
				const { baseUrl, meId } = enabled;
				const scope = pushScope(enabled);
				const api = createAccountApi({
					baseUrl,
					meId: () => meId,
					protection: () => protectionState.load(scope),
				});
				let found: Poll | undefined;
				const look = async () => {
					found = await pollFeed({
						api,
						state: createFeedState(store, scope),
						meId,
					});
				};
				// A protected account's recurring items are read from its own store,
				// open for as long as that takes. With none the shared events still go.
				await protectedAccount.inBackground(
					{ baseUrl, userId: meId, api, outbox: createOutbox(store, scope) },
					look,
				);
				if (!found) await look();
				return found as unknown as Poll;
			},
			local,
			translate: makeTranslator,
			channels: channelDefs,
			post: postFor,
		});
		if (__DEV__) console.log(`push poll posted ${posted}`);
		return BackgroundTask.BackgroundTaskResult.Success;
	} catch (error) {
		// Offline or the server is down: the next run tries again.
		console.warn("push poll failed", error);
		return BackgroundTask.BackgroundTaskResult.Failed;
	}
});

export async function startPolling(): Promise<void> {
	await BackgroundTask.registerTaskAsync(POLL_TASK, { minimumInterval: 15 });
}

export async function stopPolling(): Promise<void> {
	if (await TaskManager.isTaskRegisteredAsync(POLL_TASK)) {
		await BackgroundTask.unregisterTaskAsync(POLL_TASK);
	}
}

/** Runs the task now instead of waiting for WorkManager (debug builds, checks). */
export function pollNowForTesting(): Promise<boolean> {
	return BackgroundTask.triggerTaskWorkerForTestingAsync();
}
