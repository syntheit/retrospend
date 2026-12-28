/** Sign-up takes a username and a name by the profile's rules, through the real route. */
import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { authPost, madeCredential } from "~/test/credentials";
import { adminDb } from "~/test/pg-harness";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

const handle = (length = 13) =>
	`U${randomBytes(length).toString("hex")}`.slice(0, length);

async function signUp(body: Record<string, unknown>) {
	const email = `${randomUUID()}@pg-test.invalid`;
	const res = await authPost("/sign-up/email", {
		email,
		password: madeCredential().text,
		name: "Lucía",
		username: handle(),
		...body,
	});
	const row = await adminDb.user.findUnique({
		where: { email },
		select: { username: true, name: true },
	});
	return { status: res.status, body: await res.json(), row };
}

describe("sign-up", () => {
	it("refuses a username the profile would refuse, and makes no account", async () => {
		for (const [username, message] of [
			["", "Username is required"],
			[undefined, "username is required"],
			[null, "Username is required"],
			[5, "Username is required"],
			[handle(51), "Username can have at most 50 characters"],
			["two words", "Username can only contain letters and numbers"],
			["lucía", "Username can only contain letters and numbers"],
		] as const) {
			const made = await signUp({ username });
			expect(made).toMatchObject({ status: 400, body: { message }, row: null });
		}
	});

	it("takes the longest username, and stores it in lower case", async () => {
		const username = handle(50);
		const made = await signUp({ username });
		expect(made.status).toBe(200);
		expect(made.row?.username).toBe(username.toLowerCase());
	});

	it("refuses an empty, a too long and a sealed-looking name, and makes no account", async () => {
		for (const name of ["", "\u0007", "x".repeat(101), "\u0001k1:abc"])
			expect(await signUp({ name })).toMatchObject({
				status: 400,
				body: { message: "Enter a name of 1 to 100 characters" },
				row: null,
			});
	});

	it("takes the longest name, and drops control characters as the profile does", async () => {
		const longest = "x".repeat(100);
		expect((await signUp({ name: longest })).row?.name).toBe(longest);
		expect((await signUp({ name: "Lu\u0007cía" })).row?.name).toBe("Lucía");
	});
});
