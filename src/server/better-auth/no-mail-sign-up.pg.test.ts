/**
 * Sign-up on a server that sends no mail: nothing proves the address, so the
 * account is not verified and collects nothing that waits for it until an admin
 * marks it. Nobody is locked out, and accounts from before keep their state.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { appRouter } from "~/server/api/root";
import { createCallerFactory, createTRPCContext } from "~/server/api/trpc";
import { webCookieFor } from "~/server/api/v1/core/__tests__/harness";
import { contactHashFor } from "~/server/services/keys/contact-hash";
import { authPost, freshIp, madeCredential } from "~/test/credentials";
import { adminDb, createTestUser, fixtureDb } from "~/test/pg-harness";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

const address = () => `${randomUUID()}@pg-test.invalid`;

async function signUp(email = address()) {
	const password = madeCredential();
	const res = await authPost("/sign-up/email", {
		email,
		password: password.text,
		name: "Lucía",
		username: `n${randomBytes(6).toString("hex")}`,
	});
	expect(res.status).toBe(200);
	const { id } = await adminDb.user.findUniqueOrThrow({ where: { email } });
	return { id, email, secret: password.secret };
}
const verified = async (id: string) =>
	(await adminDb.user.findUniqueOrThrow({ where: { id } })).emailVerified;

/** A person on somebody's list, known by this address only. */
async function waitingFor(email: string) {
	const { user } = await createTestUser();
	const ghost = await fixtureDb.shadowProfile.create({
		data: {
			name: "Lucía",
			email,
			emailHash: await contactHashFor("shadow_profile", email),
			createdById: user.id,
		},
		select: { id: true },
	});
	return async () =>
		(await adminDb.shadowProfile.count({ where: { id: ghost.id } })) === 1;
}

// The first account of a server is another case, below.
beforeAll(async () => {
	await createTestUser();
	await createTestUser();
});

describe("a new account on a server without email", () => {
	it("is not verified, signs in, and collects nothing then either", async () => {
		const email = address();
		const waits = await waitingFor(email);
		const a = await signUp(email);
		expect(await verified(a.id)).toBe(false);
		const res = await authPost("/sign-in/email", {
			email,
			password: a.secret,
		});
		expect(res.status).toBe(200);
		// A sign-in tries the pick-up again, without the request waiting for it.
		await new Promise((r) => setTimeout(r, 500));
		expect(await waits()).toBe(true);
	});

	it("collects what waits for its address once an admin marks it verified", async () => {
		const email = address();
		const waits = await waitingFor(email);
		const a = await signUp(email);
		const { user: admin } = await createTestUser({ role: "ADMIN" });
		const caller = createCallerFactory(appRouter)(
			await createTRPCContext({
				headers: new Headers({
					...freshIp(),
					...(await webCookieFor(admin.id)),
				}),
			}),
		);
		await caller.admin.toggleEmailVerification({
			userId: a.id,
			verified: true,
		});
		expect(await verified(a.id)).toBe(true);
		expect(await waits()).toBe(false);
	});

	it("is verified when it is the first of the server, whose admin it is", async () => {
		const count = vi.spyOn(adminDb.user, "count").mockResolvedValueOnce(1);
		try {
			const a = await signUp();
			expect(
				await adminDb.user.findUniqueOrThrow({
					where: { id: a.id },
					select: { role: true, emailVerified: true },
				}),
			).toEqual({ role: "ADMIN", emailVerified: true });
		} finally {
			count.mockRestore();
		}
	});

	it("leaves an account that was verified before as it is", async () => {
		const a = await signUp();
		await adminDb.user.update({
			where: { id: a.id },
			data: { emailVerified: true },
		});
		await authPost("/sign-in/email", { email: a.email, password: a.secret });
		expect(await verified(a.id)).toBe(true);
	});
});
