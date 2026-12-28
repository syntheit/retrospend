/**
 * What a phone keeps signs in, and what the session table keeps does not: a
 * bearer needs the server's signature. Real Postgres, the real sign-in.
 */
import { describe, expect, it, vi } from "vitest";
import {
	adminDb,
	call,
	rowToken,
	sessionFor,
	webCookieFor,
} from "~/server/api/v1/core/__tests__/harness";
import { auth } from "~/server/better-auth";
import { authPost, freshIp, signUpOldAccount } from "~/test/credentials";
import { createTestUser } from "~/test/pg-harness";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

const me = async (bearer: string) =>
	(await call("/me", { headers: { authorization: `Bearer ${bearer}` } }))
		.status;

/** A phone's sign-in, and what it stores of the answer: the header as it came. */
async function phoneSignIn() {
	const email = `phone-${crypto.randomUUID()}@example.test`;
	const password = "correct horse battery";
	await signUpOldAccount({
		body: {
			email,
			password,
			name: "Phone",
			username: `p${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`,
		},
	});
	const res = await authPost(
		"/sign-in/email",
		{ email, password },
		{ ...freshIp(), "expo-origin": "retrospend://" },
	);
	expect(res.status).toBe(200);
	return res.headers.get("set-auth-token") ?? "";
}

describe("a bearer needs the server's signature", () => {
	it("a phone that signed in earlier stays signed in, with the token as it stored it", async () => {
		const stored = await phoneSignIn();
		expect(stored).toContain(".");
		// Encoded as in the cookie, and decoded: phones have sent both.
		expect(await me(encodeURIComponent(decodeURIComponent(stored)))).toBe(200);
		expect(await me(decodeURIComponent(stored))).toBe(200);
	});

	it("the token as the session table holds it opens nothing", async () => {
		const stored = decodeURIComponent(await phoneSignIn());
		const row = await adminDb.session.findUniqueOrThrow({
			where: { token: rowToken(stored) },
		});
		expect(await me(row.token)).toBe(401);
		expect(await me(`${row.token}.`)).toBe(401);
		expect(await me(`${row.token}.${"A".repeat(43)}`)).toBe(401);
		// Nor beside somebody's own cookie, which it must not fall back to.
		const { user: other } = await createTestUser();
		const beside = await call("/me", {
			headers: {
				...(await webCookieFor(other.id)),
				authorization: `Bearer ${row.token}`,
			},
		});
		expect(beside.status).toBe(401);
		// The control: the same row with its signature.
		expect(await me(stored)).toBe(200);
	});

	it("better-auth's own routes ask for it as /api/v1 does", async () => {
		const stored = decodeURIComponent(await phoneSignIn());
		const session = async (bearer: string) => {
			const res = await auth.handler(
				new Request(
					`${new URL(auth.options.baseURL ?? "http://localhost:1997").origin}/api/auth/get-session`,
					{ headers: { ...freshIp(), authorization: `Bearer ${bearer}` } },
				),
			);
			return ((await res.json()) as { session?: { token: string } } | null)
				?.session?.token;
		};
		expect(await session(rowToken(stored))).toBeUndefined();
		expect(await session(stored)).toBe(rowToken(stored));
	});

	it("holds for a device session too", async () => {
		const { user } = await createTestUser();
		const token = await sessionFor(user.id, {
			scopes: "read",
			clientId: "retrospend-cli",
		});
		expect(await me(token)).toBe(200);
		expect(await me(rowToken(token))).toBe(401);
	});
});
