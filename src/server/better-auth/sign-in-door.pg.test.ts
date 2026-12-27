/**
 * Guesses at one account through the real sign-in: from as many addresses as
 * the guesser likes they share one count, and the person still gets in where
 * they are known. Each `authPost` comes from an address of its own.
 */
import { randomBytes } from "node:crypto";
import { symmetricDecrypt } from "better-auth/crypto";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { appRouter } from "~/server/api/root";
import { createCallerFactory, createTRPCContext } from "~/server/api/trpc";
import { auth } from "~/server/better-auth";
import { newCredential } from "~/server/services/auth/credential";
import { SIGN_IN_TRIES } from "~/server/services/auth/sign-in-tries";
import { authPost, freshIp, madeCredential } from "~/test/credentials";
import { adminDb, createTestUser } from "~/test/pg-harness";
import { stayInWindow } from "~/test/rate-window";
import { issueLinkFor } from "~/test/reset-links";

vi.setConfig({ testTimeout: 60_000 });
vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));

const { password: PASSWORD, code: CODE } = SIGN_IN_TRIES;

async function account() {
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
	return { id: user.id, email: user.email, secret };
}
type Account = Awaited<ReturnType<typeof account>>;

const signIn = (a: Account, headers = {}, password = a.secret) =>
	authPost("/sign-in/email", { email: a.email, password }, headers);
const guess = (a: { email: string }, headers = {}) =>
	authPost(
		"/sign-in/email",
		{ email: a.email, password: madeCredential().secret },
		headers,
	);
/** Statuses of `n` guesses, one after the other. */
async function guesses(a: { email: string }, n: number, headers = {}) {
	const seen: number[] = [];
	for (let i = 0; i < n; i++) seen.push((await guess(a, headers)).status);
	return seen;
}
const cookiesOf = (res: Response) =>
	res.headers
		.getSetCookie()
		.map((c) => c.split(";")[0] ?? "")
		.filter((c) => !c.endsWith("="));
const deviceOf = (res: Response) =>
	cookiesOf(res).find((c) => c.startsWith("retrospend.known_device=")) ?? "";
/** Nothing of the account is known anywhere but by the cookie a test holds. */
const forgetSessions = (a: Account) =>
	adminDb.session.deleteMany({ where: { userId: a.id } });
const wrong = (n: number) => Array(n).fill(401);

beforeAll(async () => {
	await createTestUser();
	await createTestUser();
});
beforeEach(() => stayInWindow(PASSWORD.windowMs));

describe("guesses at a password", () => {
	it("stop at ten an hour, from however many addresses, and then the right one waits too", async () => {
		const a = await account();
		expect(await guesses(a, PASSWORD.stranger + 5)).toEqual([
			...wrong(PASSWORD.stranger),
			...Array(5).fill(429),
		]);
		const refused = await signIn(a);
		expect(refused.status).toBe(429);
		expect(await refused.json()).toMatchObject({
			code: "SIGN_IN_TRIES_NEW_DEVICE",
		});
		expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
	});

	it("do the same for an address without an account", async () => {
		const nobody = {
			email: `${randomBytes(8).toString("hex")}@pg-test.invalid`,
		};
		expect(await guesses(nobody, PASSWORD.stranger + 1)).toEqual([
			...wrong(PASSWORD.stranger),
			429,
		]);
	});

	it("count for one account only, in whatever case it is typed", async () => {
		const [a, b] = [await account(), await account()];
		await guesses({ email: a.email.toUpperCase() }, PASSWORD.stranger);
		expect((await signIn(a)).status).toBe(429);
		expect((await signIn(b)).status).toBe(200);
	});

	it("side by side do not get more than one after the other", async () => {
		const a = await account();
		const all = await Promise.all(Array.from({ length: 30 }, () => guess(a)));
		expect(all.filter((r) => r.status === 401)).toHaveLength(PASSWORD.stranger);
	});

	it("that are right cost nothing", async () => {
		const a = await account();
		for (let i = 0; i < PASSWORD.stranger + 5; i++) {
			expect((await signIn(a)).status).toBe(200);
			await forgetSessions(a);
		}
	});
});

describe("the person, while a stranger guesses", () => {
	it("signs in on a device they signed in on before, from any address", async () => {
		const a = await account();
		const cookie = deviceOf(await signIn(a));
		await forgetSessions(a);
		await guesses(a, PASSWORD.stranger + 1);
		expect((await signIn(a)).status).toBe(429);
		expect((await signIn(a, { cookie })).status).toBe(200);
	});

	it("signs in from an address where they have an open session, IPv6 network included", async () => {
		const a = await account();
		const home = { "x-forwarded-for": "2001:db8:77:1::5" };
		await adminDb.session.create({
			data: {
				userId: a.id,
				token: randomBytes(16).toString("hex"),
				expiresAt: new Date(Date.now() + 60_000),
				ipAddress: "2001:db8:77:1::",
			},
		});
		await guesses(a, PASSWORD.stranger + 1);
		expect((await signIn(a, home)).status).toBe(200);
		expect(
			(await signIn(a, { "x-forwarded-for": "2001:db8:77:2::5" })).status,
		).toBe(429);
	});

	it("signs in anywhere after a reset by the mailed link", async () => {
		const a = await account();
		await guesses(a, PASSWORD.stranger + 1);
		const here = freshIp();
		const next = madeCredential();
		const caller = createCallerFactory(appRouter)(
			await createTRPCContext({ headers: new Headers(here) }),
		);
		await caller.auth.resetPassword({
			token: await issueLinkFor(a.id),
			newPassword: next.text,
		});
		expect((await signIn(a, here, next.secret)).status).toBe(200);
		expect((await signIn(a, {}, next.secret)).status).toBe(429);
	});

	it("is limited there too, on a count of its own", async () => {
		const a = await account();
		const cookie = deviceOf(await signIn(a));
		await forgetSessions(a);
		expect(await guesses(a, PASSWORD.known + 1, { cookie })).toEqual([
			...wrong(PASSWORD.known),
			429,
		]);
		// The strangers' count is untouched.
		expect((await signIn(a)).status).toBe(200);
	});
});

describe("the cookie of a known device", () => {
	it("is for the account it was given for, and cannot be made up", async () => {
		const [a, b] = [await account(), await account()];
		const cookie = deviceOf(await signIn(b));
		await guesses(a, PASSWORD.stranger);
		const made = `retrospend.known_device=${"a".repeat(32)}.${"b".repeat(64)}`;
		for (const one of [cookie, made])
			expect((await signIn(a, { cookie: one })).status).toBe(429);
	});

	it("serves several accounts on one device, and is closed to scripts", async () => {
		const [a, b] = [await account(), await account()];
		const first = deviceOf(await signIn(a));
		const answer = await signIn(b, { cookie: first });
		const both = deviceOf(answer);
		for (const one of [a, b]) {
			await forgetSessions(one);
			await guesses(one, PASSWORD.stranger);
			expect((await signIn(one, { cookie: both })).status).toBe(200);
		}
		const set = answer.headers
			.getSetCookie()
			.find((c) => c.startsWith("retrospend.known_device="));
		expect(set).toMatch(/HttpOnly/i);
		expect(set).toMatch(/SameSite=Lax/i);
	});
});

describe("two-factor codes", () => {
	/** An account with two-factor on; `code` is what the person's app shows. */
	async function guarded() {
		const a = await account();
		const first = await signIn(a);
		const cookie = cookiesOf(first).join("; ");
		await authPost("/two-factor/enable", { password: a.secret }, { cookie });
		const row = await adminDb.twoFactor.findFirstOrThrow({
			where: { userId: a.id },
		});
		await adminDb.twoFactor.update({
			where: { id: row.id },
			data: { verified: true },
		});
		await adminDb.user.update({
			where: { id: a.id },
			data: { twoFactorEnabled: true },
		});
		await forgetSessions(a);
		const secret = await symmetricDecrypt({
			key: (await auth.$context).secretConfig,
			data: row.secret,
		});
		return {
			...a,
			device: deviceOf(first),
			code: async () =>
				(await auth.api.generateTOTP({ body: { secret } })).code,
		};
	}
	const wrongFor = async (a: Awaited<ReturnType<typeof guarded>>) =>
		String((Number(await a.code()) + 7) % 1_000_000).padStart(6, "0");
	/** The plugin's own lock, ten in a row for 15 minutes, is over. */
	const unlock = (a: Account) =>
		adminDb.twoFactor.updateMany({
			where: { userId: a.id },
			data: { failedVerificationCount: 0, lockedUntil: null },
		});

	it("gives no known device for the password alone", async () => {
		const a = await guarded();
		expect(deviceOf(await signIn(a))).toBe("");
	});

	it("stop at 30 a day for somebody with the password, and the person's device goes on", async () => {
		const a = await guarded();
		const seen: number[] = [];
		for (let i = 0; i < CODE.stranger + 2; i++) {
			// A fresh challenge each time: five guesses end one.
			const cookie = cookiesOf(await signIn(a)).join("; ");
			await unlock(a);
			const res = await authPost(
				"/two-factor/verify-totp",
				{ code: await wrongFor(a) },
				{ cookie },
			);
			seen.push(res.status);
		}
		expect(seen).toEqual([...wrong(CODE.stranger), 429, 429]);
		await unlock(a);

		const cookie = [
			...cookiesOf(await signIn(a, { cookie: a.device })),
			a.device,
		].join("; ");
		const done = await authPost(
			"/two-factor/verify-totp",
			{ code: await a.code() },
			{ cookie },
		);
		expect(done.status).toBe(200);
		expect(deviceOf(done)).toContain(a.device.split(".")[0]);
	});
});
