import * as BackgroundTask from "expo-background-task";
import * as TaskManager from "expo-task-manager";
import type * as Poster from "@/features/recurring/posterTask";
import type * as Poll from "@/push/background";
import { POLL_TASK, POSTER_TASK } from "./names";

// Both Android background tasks, defined by the app's entry (index.ts). With
// the app killed, WorkManager starts a process that runs the entry and no
// screen: a task defined from a route file does not exist there. Importing
// expo-task-manager here is also what registers the headless task it needs.
//
// The entry runs this on every start, so it loads nothing else: each task
// requires its work when it runs.

async function run(what: string, work: () => Promise<void>) {
	try {
		await work();
		return BackgroundTask.BackgroundTaskResult.Success;
	} catch (error) {
		// Offline or the server is down: the next run tries again.
		console.warn(`${what} failed`, error);
		return BackgroundTask.BackgroundTaskResult.Failed;
	}
}

TaskManager.defineTask(POLL_TASK, () =>
	run("push poll", () => (require("@/push/background") as typeof Poll).poll()),
);

TaskManager.defineTask(POSTER_TASK, () =>
	run("recurring poster", () =>
		(require("@/features/recurring/posterTask") as typeof Poster).post(),
	),
);
