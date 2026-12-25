// What the app gave the system to keep, outside every account's own files: the
// reminders it scheduled, which fire without the app, and what was shared into
// it and not taken in yet. Neither is bound to an account's key, so an account
// that leaves the phone, or gives way to another one, takes them with it here.
import { apns } from "@/push/apns";
import { RetrospendSurfaces } from "../../modules/surfaces";

/** The reminders this phone set for itself (protection/reminders.ts). Whoever is signed in next sets their own. */
export const cancelReminders = (): Promise<void> => apns.schedule([]);

/** iOS keeps a share in the App Group; on Android it is the intent, gone once read. */
export function dropShared(): void {
	const native = RetrospendSurfaces;
	if (native?.clearShared) native.clearShared();
	else native?.consumePending();
}

/** Both, at once. What was shared while nobody is signed in is not theirs: this runs as they leave, never at a sign-in to an empty phone. */
export async function clearOutside(): Promise<void> {
	try {
		dropShared();
	} finally {
		await cancelReminders();
	}
}
