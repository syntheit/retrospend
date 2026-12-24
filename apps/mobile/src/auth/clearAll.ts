import { getErrorLog } from "@/features/feedback/runtime";

/**
 * Ends what a session leaves on the phone: waits for everything in `work`,
 * whatever fails, and reports the failures. One value that cannot be cleared
 * must not keep the token, the profile or the others.
 */
export async function clearAll(work: readonly unknown[]): Promise<void> {
	for (const result of await Promise.allSettled(work))
		if (result.status === "rejected")
			getErrorLog()
				.record("crash", result.reason)
				.catch(() => undefined);
}
