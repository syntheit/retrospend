/**
 * What a guess past the limit makes the server do (what a pass lets through is
 * in better-auth/sign-in-door.pg.test.ts). Whatever is checked there takes time
 * a stranger can measure, as often as they like.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { authPost, madeCredential } from "~/test/credentials";
import { adminDb, createTestUser } from "~/test/pg-harness";
import { stayInWindow } from "~/test/rate-window";
import { newCredential } from "./credential";
import { setOneTimePassword } from "./one-time-password";
import { SIGN_IN_TRIES } from "./sign-in-tries";

// Real implementations, counted.
const calls = vi.hoisted(() => ({ verify: 0, slowHash: 0 }));
vi.mock("~/server/services/auth/credential", async (original) => {
	const actual =
		await original<typeof import("~/server/services/auth/credential")>();
	return {
		...actual,
		verify: (input: Parameters<typeof actual.verify>[0]) => {
			calls.verify++;
			return actual.verify(input);
		},
	};
});
vi.mock("better-auth/crypto", async (original) => {
	const actual = await original<typeof import("better-auth/crypto")>();
	return {
		...actual,
		hashPassword: (password: string) => {
			calls.slowHash++;
			return actual.hashPassword(password);
		},
	};
});
vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

const { password: PASSWORD } = SIGN_IN_TRIES;

const signIn = async (email: string, password: string) =>
	(await authPost("/sign-in/email", { email, password })).status;

/** An account whose count for strangers is used up, and its password. */
async function usedUp(handedOver: boolean) {
	const { user } = await createTestUser();
	const { secret, text } = madeCredential();
	await adminDb.account.create({
		data: {
			userId: user.id,
			accountId: user.id,
			providerId: "credential",
			password: newCredential(text),
		},
	});
	if (handedOver)
		await setOneTimePassword({ email: user.email, form: "argon2id" });
	for (let i = 0; i < PASSWORD.stranger; i++)
		expect(await signIn(user.email, madeCredential().secret)).toBe(401);
	calls.verify = 0;
	calls.slowHash = 0;
	return { id: user.id, email: user.email, secret };
}

beforeEach(() => stayInWindow(PASSWORD.windowMs));

describe("a guess past the limit", () => {
	it("is held against nothing when the account has no pass, right or wrong", async () => {
		const a = await usedUp(false);
		for (const password of [a.secret, madeCredential().secret, "typed text"])
			expect(await signIn(a.email, password)).toBe(429);
		expect(calls).toEqual({ verify: 0, slowHash: 0 });
	});

	it("is held against nothing when the pass was for an earlier password", async () => {
		const a = await usedUp(true);
		await adminDb.account.updateMany({
			where: { userId: a.id },
			data: { password: newCredential(madeCredential().text) },
		});
		expect(
			await adminDb.verification.count({
				where: { identifier: `sign-in-pass:${a.id}` },
			}),
		).toBe(1);
		expect(await signIn(a.email, a.secret)).toBe(429);
		expect(calls).toEqual({ verify: 0, slowHash: 0 });
	});

	it("costs no slow hash when there is a pass, so typed text does not show it", async () => {
		const a = await usedUp(true);
		expect(await signIn(a.email, "typed text")).toBe(429);
		expect(calls).toEqual({ verify: 0, slowHash: 0 });
		// The pass is live: this one is checked.
		expect(await signIn(a.email, a.secret)).toBe(429);
		expect(calls).toEqual({ verify: 1, slowHash: 0 });
	});
});
