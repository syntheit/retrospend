import { getErrorLog } from "@/features/feedback/runtime";

/**
 * Ends what a session leaves on the phone: waits for everything in `work`,
 * whatever fails, and reports the failures. One value that cannot be cleared
 * must not keep the token, the profile or the others. True when nothing failed.
 */
export async function clearAll(work: readonly unknown[]): Promise<boolean> {
	let all = true;
	for (const result of await Promise.allSettled(work))
		if (result.status === "rejected") {
			all = false;
			getErrorLog()
				.record("crash", result.reason)
				.catch(() => undefined);
		}
	return all;
}
