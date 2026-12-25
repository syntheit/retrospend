import { assertE2eDatabase } from "../db-guard";

/**
 * One plain account (no protection keys), for the flow where an admin's reset
 * link sets a new password through the reset page (reset-plain.spec.ts). It is
 * signed up through the app like the blank accounts, and is not a persona. Its
 * flow uses it up: no other flow may sign in as it.
 */
export const PLAIN_RESET_USER = {
	name: "Plain Reset E2E User",
	username: "plainresete2e",
	email: "plain.reset.e2e@example.com",
	password: "Plain-reset-2026!",
	newPassword: "Reset-plain-2027?",
} as const;

export async function seedResetUser(
	databaseUrl: string,
	signUp: (
		email: string,
		password: string,
		name: string,
		username: string,
	) => Promise<void>,
): Promise<void> {
	assertE2eDatabase(databaseUrl);
	await signUp(
		PLAIN_RESET_USER.email,
		PLAIN_RESET_USER.password,
		PLAIN_RESET_USER.name,
		PLAIN_RESET_USER.username,
	);
}
