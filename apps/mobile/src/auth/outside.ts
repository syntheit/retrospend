// What the app gave the system to keep, outside every account's own files: the
// reminders it scheduled, which fire without the app, the notifications that
// are still shown, what was shared into it and not taken in yet, files it
// exported and pictures it picked, and what the system kept of its requests and
// of the pictures it showed, and what is kept out of the phone's backups. None is bound to an account's key, so an account
// that leaves the phone, or gives way to another one, takes them with it here.
import { deviceStore } from "@/data/sqlite-store";
import { getErrorLog } from "@/features/feedback/runtime";
import { sweepExports } from "@/features/settings/security/exportFiles";
import { emptyUrlCache } from "@/lib/url-cache";
import { forgetUploadNames } from "@/protection/upload-name";
import { apns } from "@/push/apns";
import { dismissShown } from "@/push/shown";
import { RetrospendSurfaces } from "../../modules/surfaces";

/** The reminders this phone set for itself (protection/reminders.ts). Whoever is signed in next sets their own. */
export const cancelReminders = (): Promise<void> => apns.schedule([]);

/** iOS keeps a share in the App Group; on Android it is the intent, gone once read. */
export function dropShared(): void {
	const native = RetrospendSurfaces;
	if (native?.clearShared) native.clearShared();
	else native?.consumePending();
}

/** Whose they are: the account that was signed in last, kept when the server ends its session. Gone once it left the phone. */
const OWNER = "outside.owner";

/** All of it, at once, as its account leaves. What is shared after that, while nobody is signed in, is for whoever signs in next. */
export async function clearOutside(): Promise<void> {
	const cleared = dropSharedAndReminders();
	sweepExports({ evenInUse: true });
	// Beside them: nothing above waits for the cache.
	await Promise.all([
		cleared,
		dismissShown(),
		emptyUrlCache(),
		forgetUploadNames(),
	]);
}

async function dropSharedAndReminders(): Promise<void> {
	try {
		dropShared();
	} finally {
		// On a full disk it stays, and at worst a later share is dropped.
		await deviceStore.delete(OWNER).catch(() => undefined);
		await cancelReminders();
	}
}

/**
 * `scope` is signed in from here on. Anybody but the one before finds nothing
 * of theirs, also when that one's session ended long ago; an owner that cannot
 * be read counts as somebody else. `before`: who was signed in until now, for a
 * phone that did not write it down yet.
 */
export async function takeOver(
	scope: string,
	before: string | null,
): Promise<void> {
	const owner = await deviceStore.get(OWNER).catch(() => "unknown");
	const was = owner ?? before;
	if (was === scope && owner) return;
	try {
		if (was && was !== scope)
			// What the app recorded goes with the reports of whoever is signed in.
			await Promise.all([clearOutside(), getErrorLog().clear()]);
	} finally {
		await deviceStore.set(OWNER, scope);
	}
}
