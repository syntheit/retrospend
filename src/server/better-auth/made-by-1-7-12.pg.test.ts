/**
 * What better-auth 1.7.12 made still opens, whatever version runs here: nobody
 * is signed out by an update, no password or two-factor app stops working, and
 * a phone with an older build signs in. made-by-1-7-12.json holds what that
 * version (with @better-auth/expo and api-key 1.7.10) wrote and handed out for
 * the secret and address below, taken from the real routes; only the people
 * and the dates are this test's own. Never make the file again with a newer
 * version: then it proves nothing.
 */
import { createHmac, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { call } from "~/server/api/v1/core/__tests__/harness";
import { auth } from "~/server/better-auth";
import { getWebSession } from "~/server/better-auth/web-session";
import { verifyTwoFactorCode } from "~/server/services/protection-keys/two-factor";
import { authPost } from "~/test/credentials";
import { adminDb, createTestUser } from "~/test/pg-harness";
import old from "./made-by-1-7-12.json";

// Before the server's modules read them. With https the cookies have the
// names they have in production.
vi.hoisted(() => {
	process.env.BETTER_AUTH_SECRET =
		"a test secret of made-by-1-7-12.json, used nowhere else";
	process.env.PUBLIC_URL = "https://retrospend.example";
});
vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

const DAY = 86_400_000;
const inDays = (days: number) => new Date(Date.now() + days * DAY);

/** The session as it lay in the table, of a new person. */
async function kept(
	row: (typeof old)["web" | "phone" | "device"]["row"],
	expiresAt = inDays(59.5),
) {
	const { user } = await createTestUser();
	const { id } = await adminDb.session.create({
		data: { ...row, userId: user.id, expiresAt },
	});
	return { userId: user.id, id };
}

async function withPassword(password: string) {
	const { user } = await createTestUser();
	await adminDb.account.create({
		data: {
			userId: user.id,
			accountId: user.id,
			providerId: "credential",
			password,
		},
	});
	return user;
}

/** An account whose two-factor was turned on with the old version. */
async function withTwoFactor() {
	const user = await withPassword(old.password.stored);
	await adminDb.twoFactor.create({
		data: {
			id: randomUUID(),
			userId: user.id,
			...old.twoFactor.row,
			verified: true,
		},
	});
	await adminDb.user.update({
		where: { id: user.id },
		data: { twoFactorEnabled: true },
	});
	return user;
}

/** What the person's app shows now, from the address it scanned back then: RFC 4648 and RFC 6238, no code of the library or ours. */
function appShows(): string {
	const text = new URL(old.twoFactor.totpURI).searchParams.get("secret") ?? "";
	const bits = [...text]
		.map((c) =>
			"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
				.indexOf(c)
				.toString(2)
				.padStart(5, "0"),
		)
		.join("");
	const key = Buffer.from(
		(bits.match(/.{8}/g) ?? []).map((byte) => Number.parseInt(byte, 2)),
	);
	const step = Buffer.alloc(8);
	step.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
	const mac = createHmac("sha1", key).update(step).digest();
	const at = (mac.at(-1) ?? 0) & 15;
	return String((mac.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(
		6,
		"0",
	);
}

const cookiesOf = (res: Response) =>
	res.headers
		.getSetCookie()
		.map((c) => c.split(";")[0] ?? "")
		.filter((c) => !c.endsWith("="))
		.join("; ");
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const meOf = async (headers: Record<string, string>) => {
	const res = await call("/me", { headers });
	return res.status === 200
		? ((await res.json()) as { id: string }).id
		: res.status;
};

describe("a session of the old version", () => {
	it("keeps a browser signed in, and is renewed under the same token", async () => {
		// Two days old, so this read renews it (updateAge is a day).
		const { userId, id } = await kept(old.web.row, inDays(58));
		const session = await getWebSession(
			new Headers({ cookie: old.web.cookie }),
		);
		expect(session?.user.id).toBe(userId);
		const row = await adminDb.session.findUniqueOrThrow({ where: { id } });
		expect(row.token).toBe(old.web.row.token);
		expect(row.expiresAt.getTime()).toBeGreaterThan(inDays(59).getTime());
	});

	it("keeps a phone signed in with the token it stored, and signs it out", async () => {
		const { userId } = await kept(old.phone.row);
		const token = bearer(old.phone.token);
		expect(await meOf(token)).toBe(userId);
		const out = await authPost(
			"/sign-out",
			{},
			{ ...old.phoneHeaders, ...token },
		);
		expect(out.status).toBe(200);
		expect(await meOf(token)).toBe(401);
	});

	it("keeps a device approved at /device signed in, with its scopes", async () => {
		const { userId } = await kept(old.device.row);
		const token = bearer(old.device.token);
		expect(await meOf(token)).toBe(userId);
		const write = await call("/categories", {
			method: "POST",
			headers: token,
			idempotent: true,
			body: { name: "x", color: "blue" },
		});
		expect(write.status).toBe(403);
	});
});

it("an API key of the old version is accepted, with its scopes", async () => {
	const { user } = await createTestUser();
	await adminDb.apikey.create({
		data: {
			...old.apiKey.row,
			id: randomUUID(),
			referenceId: user.id,
			createdAt: inDays(-1),
			updatedAt: inDays(-1),
			expiresAt: inDays(29),
		},
	});
	expect(await meOf({ "x-api-key": old.apiKey.key })).toBe(user.id);
	expect(await meOf({ "x-api-key": `${old.apiKey.key.slice(0, -1)}_` })).toBe(
		401,
	);
});

describe("a password stored by the old version", () => {
	it.each([
		["the typed form", old.password.stored, old.password.typed],
		["the derived form", old.derived.stored, old.derived.secret],
	])("signs in, and no other does: %s", async (_, stored, password) => {
		const { email } = await withPassword(stored);
		const signIn = async (text: string) =>
			(await authPost("/sign-in/email", { email, password: text })).status;
		expect(await signIn(password)).toBe(200);
		expect(await signIn(`${password.slice(0, -1)}!`)).toBe(401);
	});
});

describe("two-factor turned on with the old version", () => {
	it("takes the code the person's app shows, in the library and in our own check", async () => {
		const user = await withTwoFactor();
		expect(await verifyTwoFactorCode(user.id, appShows())).toBe(true);
		const first = await authPost("/sign-in/email", {
			email: user.email,
			password: old.password.typed,
		});
		expect(await first.json()).toMatchObject({ twoFactorRedirect: true });
		const second = await authPost(
			"/two-factor/verify-totp",
			{ code: appShows() },
			{ cookie: cookiesOf(first) },
		);
		expect(second.status).toBe(200);
		const session = await getWebSession(
			new Headers({ cookie: cookiesOf(second) }),
		);
		expect(session?.user.id).toBe(user.id);
	});

	it("takes each backup code written down back then, once", async () => {
		const { email } = await withTwoFactor();
		const use = async (code: string | undefined) => {
			const first = await authPost("/sign-in/email", {
				email,
				password: old.password.typed,
			});
			return (
				await authPost(
					"/two-factor/verify-backup-code",
					{ code },
					{ cookie: cookiesOf(first) },
				)
			).status;
		};
		const [one, two] = old.twoFactor.backupCodes;
		expect([await use(one), await use(one), await use(two)]).toEqual([
			200, 401, 200,
		]);
	});

	it("lets a sign-in finish that stood between password and code when the server was updated", async () => {
		const user = await withTwoFactor();
		const [challenge = "", attempts = ""] = old.halfSignIn.identifiers;
		await adminDb.verification.createMany({
			data: [
				{ identifier: challenge, value: user.id, expiresAt: inDays(0.005) },
				{ identifier: attempts, value: "0", expiresAt: inDays(0.005) },
			],
		});
		const done = await authPost(
			"/two-factor/verify-totp",
			{ code: appShows() },
			{ cookie: old.halfSignIn.cookie },
		);
		expect(done.status).toBe(200);
	});
});

describe("a phone app with the old client", () => {
	/** As @better-auth/expo 1.7.10 sends them; the cookies come decoded out of its store. */
	const post = (path: string, body: object, extra = {}) =>
		authPost(path, body, { ...old.phoneHeaders, ...extra });

	it("signs in with a code, gets its token as before and stays signed in", async () => {
		const user = await withTwoFactor();
		const first = await post("/sign-in/email", {
			email: user.email,
			password: old.password.typed,
		});
		expect(await first.json()).toMatchObject({ twoFactorRedirect: true });
		// No session for the password alone.
		expect(first.headers.get("set-auth-token")).toBeNull();
		const cookie = decodeURIComponent(cookiesOf(first));
		expect(cookie).toMatch(/^__Secure-better-auth\.two_factor=2fa-/);
		const second = await post(
			"/two-factor/verify-totp",
			{ code: appShows() },
			{ cookie },
		);
		expect(await second.json()).toMatchObject({ user: { id: user.id } });
		const token = second.headers.get("set-auth-token") ?? "";
		// The form a phone keeps: the row's token, a dot, 32 bytes in base64.
		expect(token).toMatch(/^[A-Za-z0-9]{32}\.[A-Za-z0-9+/]{43}=$/);
		expect(await meOf(bearer(token))).toBe(user.id);
		const { session } = (await auth.api.getSession({
			headers: new Headers(bearer(token)),
		})) as { session: { clientId: string } };
		expect(session.clientId).toBe(old.phone.row.clientId);
	});
});
