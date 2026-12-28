/**
 * What the pass of an operator's password costs a server that is guessed at
 * (what it lets through is in better-auth/sign-in-door.pg.test.ts).
 */
import { describe, expect, it, vi } from "vitest";
import { madeCredential } from "~/test/credentials";
import { adminDb, createTestUser } from "~/test/pg-harness";
import {
	newCredential,
	oldCredential,
	type StoredCredential,
} from "./credential";
import { spendSignInPass } from "./sign-in-pass";

const slow = vi.hoisted(() => ({ hashes: 0 }));
vi.mock("better-auth/crypto", async (original) => {
	const actual = await original<typeof import("better-auth/crypto")>();
	const counted =
		<A extends unknown[], R>(run: (...args: A) => R) =>
		(...args: A): R => {
			slow.hashes++;
			return run(...args);
		};
	return {
		...actual,
		hashPassword: counted(actual.hashPassword),
		verifyPassword: counted(actual.verifyPassword),
	};
});
vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

async function emailWith(password: StoredCredential) {
	const { user } = await createTestUser();
	await adminDb.account.create({
		data: {
			userId: user.id,
			accountId: user.id,
			providerId: "credential",
			password,
		},
	});
	return user.email;
}

describe("spendSignInPass", () => {
	// A slow hash here would tell an account from none by the time a refusal takes.
	it("runs no slow hash for typed text or for an account of the old form", async () => {
		const old = await emailWith(await oldCredential("Correct horse 1"));
		const derived = await emailWith(newCredential(madeCredential().text));
		expect(slow.hashes).toBe(1);
		for (const email of [old, derived, "nobody@pg-test.invalid"])
			for (const password of ["Correct horse 1", madeCredential().secret])
				expect(await spendSignInPass(email, password)).toBeNull();
		// The one that made the old row.
		expect(slow.hashes).toBe(1);
	});
});
