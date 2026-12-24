/**
 * One account from before sign-ins were derived in the browser: its stored
 * password is the old form of the typed one. Its flow (keyed-sign-in.spec.ts)
 * signs it in, which moves it, so no other flow may sign in as it. Not a
 * persona. (The personas are old accounts too, until auth.setup.ts signs them
 * in.)
 */
import { Pool } from "pg";
import { oldCredential } from "~/server/services/auth/credential";
import { assertE2eDatabase } from "../db-guard";

export const OLD_SIGN_IN_USER = {
	name: "Old Sign-in E2E User",
	username: "oldsignine2e",
	email: "old.signin.e2e@example.com",
	password: "Old-signin-2026!",
} as const;

export async function seedOldUser(
	databaseUrl: string,
	signUp: (
		email: string,
		password: string,
		name: string,
		username: string,
	) => Promise<void>,
): Promise<void> {
	assertE2eDatabase(databaseUrl);
	const { email, password, name, username } = OLD_SIGN_IN_USER;
	await signUp(email, password, name, username);
	const pool = new Pool({ connectionString: databaseUrl });
	try {
		await pool.query(
			`UPDATE "account" SET "password" = $1 WHERE "providerId" = 'credential' AND "userId" = (SELECT "id" FROM "user" WHERE "email" = $2)`,
			[await oldCredential(password), email],
		);
	} finally {
		await pool.end();
	}
}
