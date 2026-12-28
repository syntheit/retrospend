/**
 * Ends every browser session of everyone: a session with no client id. The
 * phone app's and the device sessions carry one and stay, and so do device
 * codes. Not for a security reason, so not `endSessions`: a script runs it once,
 * at the release that moves old accounts at their next web sign-in
 * (scripts/end-browser-sessions.ts). The addresses of the live ones stay known
 * for a day, recorded before anything ends: the people signed in now would
 * otherwise all be strangers at their own accounts at once. `withoutAddress`
 * counts the live sessions that held none.
 */
import type { PrismaClient } from "~prisma";
import { rememberSessionAddress } from "./sign-in-tries";

export async function endBrowserSessions(
	db: Pick<PrismaClient, "session">,
): Promise<{ ended: number; withoutAddress: number }> {
	const live = await db.session.findMany({
		where: { clientId: null, expiresAt: { gt: new Date() } },
		select: { userId: true, ipAddress: true },
	});
	let withoutAddress = 0;
	for (const session of live)
		if (!(await rememberSessionAddress(session))) withoutAddress++;
	const ended = await db.session.deleteMany({ where: { clientId: null } });
	return { ended: ended.count, withoutAddress };
}
