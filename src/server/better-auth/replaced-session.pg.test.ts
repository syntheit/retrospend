/**
 * A phone that signed in again while signed in ends the session it had
 * (apps/mobile/src/auth/replaced-session.ts): with that session's own token as
 * the bearer, which must end that one and no other of the account.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { handleV1Request } from "~/server/api/v1/handler";
import { auth } from "~/server/better-auth";
import { signUpOldAccount } from "~/test/credentials";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

const BASE = new URL(auth.options.baseURL ?? "http://localhost:1997").origin;
const PASSWORD = "correct horse battery";
const APP = {
	"content-type": "application/json",
	"expo-origin": "retrospend://",
};
const post = (path: string, body: object, headers: Record<string, string>) =>
	auth.handler(
		new Request(`${BASE}/api/auth${path}`, {
			method: "POST",
			headers,
			body: JSON.stringify(body),
		}),
	);
const me = async (token: string) =>
	(
		await handleV1Request(
			new Request(`${BASE}/api/v1/me`, {
				headers: { authorization: `Bearer ${token}` },
			}),
		)
	).status;

it("ends the session whose token it shows, and the one that replaced it goes on", async () => {
	const email = `${randomUUID()}@pg-test.invalid`;
	await signUpOldAccount({
		body: {
			email,
			password: PASSWORD,
			name: "Phone",
			username: `p${randomBytes(6).toString("hex")}`,
		},
	});
	const signIn = async () => {
		const answer = await post(
			"/sign-in/email",
			{ email, password: PASSWORD },
			APP,
		);
		return answer.headers.get("set-auth-token") as string;
	};
	const [first, second] = [await signIn(), await signIn()];
	expect([await me(first), await me(second)]).toEqual([200, 200]);
	const end = () =>
		post("/sign-out", {}, { ...APP, authorization: `Bearer ${first}` });
	expect((await end()).status).toBe(200);
	expect([await me(first), await me(second)]).toEqual([401, 200]);
	// Told again, it says so or does not mind: never a reason to keep the token.
	expect([200, 401]).toContain((await end()).status);
	expect(await me(second)).toBe(200);
});
