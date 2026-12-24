/**
 * One account with Advanced protection on (protection-notice.spec.ts). It is
 * signed up through the app and owns one project made through the app, so a
 * sealed run seals both like any other text; then the state is set on the
 * owner connection, since the app cannot turn it on yet. It holds no keys, so
 * it signs in like any other account. Not a persona: no ledger, and no other
 * flow signs in as it.
 */
import { Pool } from "pg";
import { E2E_BASE_URL } from "../constants";
import { assertE2eDatabase } from "../db-guard";
import { newPasswordText } from "./credentials";

export const PROTECTED_USER = {
	name: "Protected E2E User",
	username: "protectede2e",
	email: "protected.e2e@example.com",
	password: "Protected-e2e-2026!",
} as const;

async function post(
	path: string,
	body: unknown,
	cookie?: string,
): Promise<Response> {
	const response = await fetch(`${E2E_BASE_URL}${path}`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Origin: E2E_BASE_URL,
			...(cookie ? { Cookie: cookie } : {}),
		},
		body: JSON.stringify(body),
	});
	if (!response.ok)
		throw new Error(`Protected user: ${path} answered ${response.status}`);
	return response;
}

export async function seedProtectedUser(databaseUrl: string): Promise<void> {
	assertE2eDatabase(databaseUrl);
	const signedUp = await post("/api/auth/sign-up/email", {
		...PROTECTED_USER,
		password: await newPasswordText(PROTECTED_USER.password),
	});
	const cookie = signedUp.headers
		.getSetCookie()
		.map((c) => c.split(";")[0])
		.join("; ");
	await post(
		"/api/trpc/project.create",
		{ json: { name: "Protected Trip", primaryCurrency: "USD" } },
		cookie,
	);
	const pool = new Pool({ connectionString: databaseUrl });
	try {
		await pool.query(
			`UPDATE "user" SET "protectionState" = 'ON', "emailVerified" = true WHERE email = $1`,
			[PROTECTED_USER.email],
		);
	} finally {
		await pool.end();
	}
}

/** The id of the account's project, for its address. */
export async function protectedProjectId(databaseUrl: string): Promise<string> {
	assertE2eDatabase(databaseUrl);
	const pool = new Pool({ connectionString: databaseUrl });
	try {
		const { rows } = await pool.query<{ id: string }>(
			`SELECT p."id" FROM "project" p JOIN "user" u ON u."id" = p."createdById" WHERE u."email" = $1`,
			[PROTECTED_USER.email],
		);
		if (!rows[0]) throw new Error("Protected user: no project");
		return rows[0].id;
	} finally {
		await pool.end();
	}
}
