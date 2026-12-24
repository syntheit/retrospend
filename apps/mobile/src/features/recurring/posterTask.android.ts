import * as BackgroundTask from "expo-background-task";
import * as TaskManager from "expo-task-manager";
import { AppState } from "react-native";
import { createAccountApi } from "@/auth/account-api";
import { deviceFlagOn } from "@/data/deviceWrites";
import { createOutbox } from "@/data/outbox";
import { accountScope } from "@/data/scope";
import { accountStore, signedInAccount } from "@/data/sqlite-store";
import { AccountGone, type KeyValueStore } from "@/data/store";
import { protectionState } from "@/protection/state";
import { createEnabledStore } from "@/push/enabled";
import { type PosterOutcome, type PosterWho, runPosterTask } from "./poster";
import { postForAccount } from "./posterAccount";

// Android without Google services: the same WorkManager path as the push poll
// (expo-background-task, AndroidX; no Play services) wakes the app about every
// 15 minutes, the minimum Android allows, and the task posts what is due. It
// runs only under the dev flag, only for the account that armed it, and only
// while the app is not on screen. Android may run it late when the phone is
// dozing: a late run posts every missed period (the cap is 31 per run).

export const POSTER_TASK = "retrospend.recurring.post";

/** The account's durable store. Never made here: the account may have left. */
async function durableOf(who: PosterWho) {
	const store = await accountStore(accountScope(who.baseUrl, who.meId));
	if (!store) throw new AccountGone();
	return store.durable;
}
const armedIn = (durable: KeyValueStore) =>
	createEnabledStore(durable, "poster.enabled");

/** The account's outbox as the task opens it: the same scope as the app's. */
export const outboxFor = async (who: PosterWho) =>
	createOutbox(await durableOf(who), accountScope(who.baseUrl, who.meId));

function postFor(who: PosterWho): Promise<PosterOutcome> {
	return postForAccount(who, {
		makeClient: () =>
			createAccountApi({
				baseUrl: who.baseUrl,
				meId: () => who.meId,
				protection: () =>
					protectionState.load(accountScope(who.baseUrl, who.meId)),
			}),
		makeOutbox: () => outboxFor(who),
	});
}

TaskManager.defineTask(POSTER_TASK, async () => {
	try {
		// A build without the flag may still hold a registration from one with it.
		if (!deviceFlagOn()) return BackgroundTask.BackgroundTaskResult.Success;
		const outcome = await runPosterTask({
			who: async () => {
				const account = await signedInAccount();
				return account && armedIn(account.store.durable).get();
			},
			appActive: () => AppState.currentState === "active",
			run: postFor,
		});
		if (__DEV__) console.log(`recurring poster ${outcome.status}`);
		return BackgroundTask.BackgroundTaskResult.Success;
	} catch (error) {
		// Offline or the server is down: the next run tries again.
		console.warn("recurring poster failed", error);
		return BackgroundTask.BackgroundTaskResult.Failed;
	}
});

/** Arms the task for `who`. Only under the dev flag: a build without it registers nothing. */
export async function startPosterTask(who: PosterWho): Promise<void> {
	if (!deviceFlagOn()) return;
	await armedIn(await durableOf(who)).set(who);
	if (await TaskManager.isTaskRegisteredAsync(POSTER_TASK)) return;
	await BackgroundTask.registerTaskAsync(POSTER_TASK, { minimumInterval: 15 });
}

export async function stopPosterTask(): Promise<void> {
	if (await TaskManager.isTaskRegisteredAsync(POSTER_TASK)) {
		await BackgroundTask.unregisterTaskAsync(POSTER_TASK);
	}
}
