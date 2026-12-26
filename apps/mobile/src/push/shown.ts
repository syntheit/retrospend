import { apns } from "./apns";
import { local } from "./local";

/**
 * Takes away the notifications of this app that the system shows: they name
 * amounts, and outlive the session they were for. Only this app's, on either
 * platform. Whoever leaves the phone calls it (auth/outside.ts, session.tsx),
 * and an account whose protection comes on (protection/plain-copies.ts).
 */
export async function dismissShown(): Promise<void> {
	local.dismissShown();
	await apns.dismissShown();
}
