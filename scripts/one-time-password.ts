/**
 * Gives one account a new password and prints it once. For the person who runs
 * the server, when nobody can reset it another way: a sole admin who is locked
 * out with no email set up.
 *
 * It signs the account out everywhere and drops its pending reset links, like
 * an admin reset. An account with Advanced protection keys is refused: only
 * its password or its recovery key opens it. The password goes to this
 * terminal and nowhere else, so hand it over and have the person change it.
 *
 * --old writes the form an image from before the sign-in change reads. Run it
 * from the new image just before going back to such an image, for the admin,
 * who then resets the others. Without --old the person can sign in on the
 * phone at once.
 *
 * Needs the app's environment: DATABASE_URL (the owner role, as the app uses)
 * and BETTER_AUTH_SECRET.
 *
 * Usage (in the app container, as root: not-as-app.ts):
 *   docker exec -u root retrospend node_modules/.bin/tsx scripts/one-time-password.ts <email>
 *   docker exec -u root retrospend node_modules/.bin/tsx scripts/one-time-password.ts <email> --old
 */
import "./not-as-app";
import { db } from "../src/server/db";
import { setOneTimePassword } from "../src/server/services/auth/one-time-password";
import { ProtectedPasswordError } from "../src/server/services/protection-keys/password-writes";

async function main() {
	const args = process.argv.slice(2);
	const old = args.includes("--old");
	const rest = args.filter((arg) => arg !== "--old");
	const [email] = rest;
	if (!email || rest.length !== 1 || email.startsWith("--")) {
		console.error(
			"Usage: node_modules/.bin/tsx scripts/one-time-password.ts <email> [--old]",
		);
		process.exitCode = 2;
		return;
	}
	const password = await setOneTimePassword({
		email,
		form: old ? "old" : "argon2id",
	});
	console.log(`New password: ${password}`);
	console.log("Signed out everywhere. Change it after signing in.");
}

/** Fixed words only: a database error can quote a value. */
function why(error: unknown): string {
	if (error instanceof ProtectedPasswordError)
		return "this account has Advanced protection keys";
	if ((error as { code?: unknown } | null)?.code === "NOT_FOUND")
		return "no account with a password has that address";
	return error instanceof Error ? error.name : "unknown error";
}

main()
	.catch((error: unknown) => {
		console.error(`Nothing changed: ${why(error)}`);
		process.exitCode = 1;
	})
	.finally(() => db.$disconnect());
