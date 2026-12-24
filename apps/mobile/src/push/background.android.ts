import * as BackgroundTask from "expo-background-task";
import * as TaskManager from "expo-task-manager";
import { createAccountApi } from "@/auth/account-api";
import { signedInAccount } from "@/data/sqlite-store";
import { protectionState } from "@/protection/state";
import { createEnabledStore, pushScope } from "./enabled";
import { createFeedState, pollFeed } from "./feed";
import { local } from "./local";
import { runPoll } from "./runPoll";
import { channelDefs, makeTranslator, postFor } from "./texts";

// Android without Google services: WorkManager (through expo-background-task)
// wakes the app about every 15 minutes, the minimum Android allows, and the
// task polls the feeds and posts local notifications. Android may run it
// later when the phone is dozing; the cursor makes a late run catch up.

export const POLL_TASK = "retrospend.push.poll";

TaskManager.defineTask(POLL_TASK, async () => {
	try {
		// Nobody signed in, or an account that left: nothing to do, and nothing is made.
		const account = await signedInAccount();
		if (!account) return BackgroundTask.BackgroundTaskResult.Success;
		const { durable } = account.store;
		const posted = await runPoll({
			enabled: () => createEnabledStore(durable).get(),
			poll: (enabled) =>
				pollFeed({
					api: createAccountApi({
						baseUrl: enabled.baseUrl,
						meId: () => enabled.meId,
						protection: () => protectionState.load(pushScope(enabled)),
					}),
					state: createFeedState(durable, pushScope(enabled)),
					meId: enabled.meId,
				}),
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
