/**
 * What a person may write of their own user and session row through
 * better-auth's routes: at sign-up a username, and nothing after it (the
 * profile routes change the rest). The role and the account's state are the
 * server's, whatever the request body says.
 */
import { randomBytes, randomUUID } from "node:crypto";
import type { BetterAuthOptions } from "better-auth";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { auth } from "~/server/better-auth";
import { authPost, madeCredential } from "~/test/credentials";
import { adminDb, createTestUser } from "~/test/pg-harness";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

const ROW = {
	name: true,
	username: true,
	email: true,
	image: true,
	role: true,
	isActive: true,
	twoFactorEnabled: true,
	timeZone: true,
	protectionState: true,
} as const;

const storedUser = (email: string) =>
	adminDb.user.findUnique({ where: { email }, select: ROW });

async function signUp(extra: Record<string, unknown> = {}) {
	const email = `${randomUUID()}@pg-test.invalid`;
	const username = `c${randomBytes(6).toString("hex")}`;
	const res = await authPost("/sign-up/email", {
		email,
		password: madeCredential().text,
		name: "Lucía",
		username,
		...extra,
	});
	const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
	return { res, email, username, headers: { cookie } };
}

async function signedUp() {
	const a = await signUp();
	expect(a.res.status).toBe(200);
	return a;
}

// The first account of a server is made its admin: these tests are about the
// second and later ones.
beforeAll(async () => {
	await createTestUser();
	await createTestUser();
});

describe("the fields better-auth takes from a request body", () => {
	/** Every one the person may set, and why it is safe. */
	const SETTABLE = {
		"user.username":
			"chosen at sign-up, where the create hook checks format, use and reservations; /update-user is not routed",
	};

	it("are closed unless they are named here", async () => {
		// The options better-auth runs with, and the two places its parser reads
		// (dist/db/schema.mjs getFields): the config's own fields and the plugins'.
		const options: BetterAuthOptions = (await auth.$context).options;
		const fields = (["user", "session", "account"] as const).flatMap((model) =>
			[
				options[model]?.additionalFields,
				...(options.plugins ?? []).map((p) => p.schema?.[model]?.fields),
			].flatMap((source) =>
				Object.entries(source ?? {}).map(([name, field]) => ({
					name: `${model}.${name}`,
					open: field.input !== false,
				})),
			),
		);
		// The walk reaches the config's fields and a plugin's.
		expect(fields.map((f) => f.name)).toEqual(
			expect.arrayContaining([
				"user.role",
				"user.twoFactorEnabled",
				"session.scopes",
			]),
		);
		expect(fields.filter((f) => f.open).map((f) => f.name)).toEqual(
			Object.keys(SETTABLE),
		);
	});
});

describe("sign-up", () => {
	it("cannot set the role", async () => {
		for (const role of ["ADMIN", "", null]) {
			const a = await signUp({ role });
			expect(a.res.status).toBe(200);
			expect(await storedUser(a.email)).toMatchObject({
				role: "USER",
				username: a.username,
			});
		}
	});

	it("cannot set whether the account is active", async () => {
		for (const isActive of [false, null]) {
			const a = await signUp({ isActive });
			expect(a.res.status).toBe(200);
			expect(await storedUser(a.email)).toMatchObject({ isActive: true });
		}
	});

	it("cannot set two-factor, protection or the time zone", async () => {
		const a = await signUp({ twoFactorEnabled: true });
		expect((await storedUser(a.email))?.twoFactorEnabled).toBe(false);
		for (const extra of [
			{ protectionState: "protected" },
			{ timeZone: "America/Argentina/Buenos_Aires" },
		]) {
			const b = await signUp(extra);
			expect(b.res.status).toBe(400);
			expect(await storedUser(b.email)).toBeNull();
		}
	});

	it("cannot set a picture address", async () => {
		const a = await signUp({ image: "https://example.invalid/a.png" });
		expect(a.res.status).toBe(400);
		expect(await storedUser(a.email)).toBeNull();
	});

	it("still makes the first account of a server its admin", async () => {
		const count = vi.spyOn(adminDb.user, "count").mockResolvedValueOnce(1);
		try {
			const a = await signedUp();
			expect(count).toHaveBeenCalled();
			expect((await storedUser(a.email))?.role).toBe("ADMIN");
		} finally {
			count.mockRestore();
		}
	});
});

describe("a signed-in person", () => {
	const CHANGES = [
		{ role: "ADMIN" },
		{ role: "ADMIN", name: "Other" },
		{ role: "", isActive: false, name: "Other" },
		{ username: "Not A Name!" },
		{ name: "Other" },
		{ image: "https://example.invalid/a.png" },
	];

	it("cannot write the user row through /update-user", async () => {
		const a = await signedUp();
		const before = await storedUser(a.email);
		// The cookie is a session better-auth accepts.
		const session = await auth.api.getSession({
			headers: new Headers(a.headers),
		});
		expect(session?.user.email).toBe(a.email);
		for (const body of CHANGES) {
			for (const path of [
				"/update-user",
				"/update-user/",
				"/%75pdate-user",
				"//update-user",
			])
				expect((await authPost(path, body, a.headers)).status).toBe(404);
		}
		expect(await storedUser(a.email)).toEqual(before);
	});

	// Called in process, where the list of paths that are not routed does not
	// apply: the closed fields hold on their own.
	it("cannot set the role or the active state in a profile update", async () => {
		const a = await signedUp();
		const headers = new Headers(a.headers);
		const update = (body: Record<string, unknown>) =>
			auth.api.updateUser({ body, headers });
		for (const body of [
			{ role: "ADMIN" },
			{ role: "ADMIN", name: "Other" },
			{ isActive: true, name: "Other" },
		])
			await expect(update(body)).rejects.toMatchObject({ statusCode: 400 });
		expect(await storedUser(a.email)).toMatchObject({
			role: "USER",
			name: "Lucía",
		});
		// An empty value is not refused, it is left out; the rest is written.
		await update({ role: "", isActive: false, name: "Renamed" });
		expect(await storedUser(a.email)).toMatchObject({
			role: "USER",
			isActive: true,
			name: "Renamed",
		});
	});

	it("cannot set the scopes or the client of the session", async () => {
		const a = await signedUp();
		for (const body of [
			{ scopes: "read admin" },
			{ clientId: "retrospend-mobile" },
			{ scopes: null, clientId: "" },
		])
			expect((await authPost("/update-session", body, a.headers)).status).toBe(
				400,
			);
		expect(
			await adminDb.session.findMany({
				where: { user: { email: a.email } },
				select: { scopes: true, clientId: true },
			}),
		).toEqual([{ scopes: null, clientId: null }]);
	});
});
