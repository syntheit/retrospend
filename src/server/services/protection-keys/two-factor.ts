/**
 * Checks a two-factor code for a signed-in user without going through
 * better-auth's /two-factor/verify-totp. That route refuses the mobile app's
 * scoped sessions (better-auth/scoped-sessions.ts), and calling it records a
 * failed sign-in. It opens no session, so it spends no code: the one that just
 * signed the person in is still good here.
 */
import { auth } from "~/server/better-auth";
import { stepOfCode } from "~/server/services/auth/two-factor-code";

/** Whether `code` is the user's current two-factor code (or the step before or after). */
export async function verifyTwoFactorCode(
	userId: string,
	code: string,
	now = Date.now(),
): Promise<boolean> {
	const { secretConfig } = await auth.$context;
	return (await stepOfCode(secretConfig, userId, code, now)) !== null;
}
