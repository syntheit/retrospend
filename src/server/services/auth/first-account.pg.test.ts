/**
 * Who becomes the admin of a new server, through the real sign-up. Every test
 * starts from a server with no account: this file empties its worker's database.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { authPost, madeCredential } from "~/test/credentials";
import { holdLock } from "~/test/locks";
import { adminDb, createTestUser } from "~/test/pg-harness";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

async function signUp() {
	const email = `${randomUUID()}@pg-test.invalid`;
	const res = await authPost("/sign-up/email", {
		email,
		password: madeCredential().text,
		name: "Lucía",
		username: `f${randomBytes(6).toString("hex")}`,
	});
	expect(res.status).toBe(200);
	return email;
}
const people = () =>
	adminDb.user.findMany({
		orderBy: { createdAt: "asc" },
		select: { email: true, role: true, emailVerified: true },
	});

beforeEach(async () => {
	// What a sign-up of the test before still writes, unawaited, can deadlock with
	// it: Postgres then stops one of the two, and the next try finds it gone.
	for (let left = 5; ; left--)
		try {
			await adminDb.$executeRaw`TRUNCATE "user" CASCADE`;
			return;
		} catch (error) {
			if (left === 0 || !String(error).includes("40P01")) throw error;
		}
});

describe("the first account of a server", () => {
	it("is its admin, and verified without mail; the second is neither", async () => {
		const [first, second] = [await signUp(), await signUp()];
		expect(await people()).toEqual([
			{ email: first, role: "ADMIN", emailVerified: true },
			{ email: second, role: "USER", emailVerified: false },
		]);
	});

	it("is one, also when three sign up at the same moment", async () => {
		// Held until all three accounts exist: each then sees the other two.
		await holdLock(
			(tx) =>
				tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('first-account'))`,
			async () => {
				await vi.waitFor(async () => expect(await people()).toHaveLength(3), {
					timeout: 10_000,
				});
			},
			() => Promise.all([signUp(), signUp(), signUp()]),
		);
		const made = await people();
		expect(made.map((p) => p.role).sort()).toEqual(["ADMIN", "USER", "USER"]);
		// Without mail, the admin is the one who is verified.
		for (const p of made) expect(p.emailVerified).toBe(p.role === "ADMIN");
	});

	it("is not a second admin when a later one was made before this one was seen", async () => {
		await createTestUser({ role: "ADMIN" });
		await adminDb.user.updateMany({
			data: { createdAt: new Date(Date.now() + 60_000) },
		});
		const email = await signUp();
		expect((await people()).find((p) => p.email === email)?.role).toBe("USER");
	});

	it("is nobody new on a server that has accounts and no admin, and the documented command makes one", async () => {
		const old = await signUp();
		await adminDb.user.updateMany({
			data: { role: "USER", emailVerified: false },
		});
		const next = await signUp();
		expect((await people()).map((p) => p.role)).toEqual(["USER", "USER"]);

		await adminDb.$executeRaw`
			UPDATE "user" SET "role" = 'ADMIN', "emailVerified" = true WHERE "email" = ${old}`;
		expect(await people()).toEqual([
			{ email: old, role: "ADMIN", emailVerified: true },
			{ email: next, role: "USER", emailVerified: false },
		]);
	});
});
