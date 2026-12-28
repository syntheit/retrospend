/**
 * Signs everyone out of the web, once, at the production release where accounts
 * start to move to the new sign-in: an account moves when the person types the
 * password on the web, and a web session can last 60 days or more. The phone
 * app's sessions, device sessions and device codes stay.
 *
 * The address each live session was opened from stays known to its account for
 * a day, so a stranger who guesses at the account does not keep the person out
 * there (services/auth/sign-in-tries.ts). Somebody whose address changed since
 * is new to the server, as on any new device.
 *
 * Needs the app's environment: DATABASE_URL (the owner role, as the app uses)
 * and BETTER_AUTH_SECRET.
 *
 * Usage (in the app container, as root: not-as-app.ts):
 *   docker exec -u root retrospend node_modules/.bin/tsx scripts/end-browser-sessions.ts          # dry run, counts
 *   docker exec -u root retrospend node_modules/.bin/tsx scripts/end-browser-sessions.ts --apply  # sign out
 */
import "./not-as-app";
import { db } from "../src/server/db";
import { endBrowserSessions } from "../src/server/services/auth/browser-sessions";

async function main() {
	if (!process.argv.includes("--apply")) {
		const count = await db.session.count({ where: { clientId: null } });
		console.log(
			`Browser sessions: ${count}. Dry run. Pass --apply to end them.`,
		);
		return;
	}
	const { ended, withoutAddress } = await endBrowserSessions(db);
	console.log(
		`Browser sessions ended: ${ended}. Live ones without an address: ${withoutAddress}.`,
	);
}

main()
	.catch((error: unknown) => {
		console.error(
			`Failed: ${error instanceof Error ? error.name : "unknown error"}`,
		);
		process.exitCode = 1;
	})
	.finally(() => db.$disconnect());
