/**
 * What a person does with a password on the web, with the web's own code
 * (src/lib/protection) against the real routes: one browser with its storage
 * and its session cookie, and everything it sends recorded. The forms
 * themselves are the e2e flows'.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { fromBase64Url } from "@retrospend/crypto";
import {
	createEnableCallbacks,
	type EnablePorts,
	KeyFlowError,
} from "@retrospend/crypto/client";
import { createWebPrimitives } from "@retrospend/crypto/web";
import { TRPCError } from "@trpc/server";
import { symmetricEncrypt } from "better-auth/crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type AuthResult,
	newPasswordText,
	sessionSecret,
	signInWithPassword,
} from "~/lib/protection/password";
import {
	accountIsKeyed,
	rotatePassword,
} from "~/lib/protection/sign-in-secret";
import { authRouter } from "~/server/api/routers/auth";
import { profileRouter } from "~/server/api/routers/profile";
import { createCallerFactory } from "~/server/api/trpc";
import { call } from "~/server/api/v1/core/__tests__/harness";
import { auth } from "~/server/better-auth";
import { authPost, freshIp, signUpOldAccount } from "~/test/credentials";
import { adminDb } from "~/test/pg-harness";
import { issueLinkFor } from "~/test/reset-links";
import { makeSession } from "~/test/trpc-test-utils";
import { formOf } from "./credential";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));
vi.mock("~/server/mailer", () => ({ sendEmail: vi.fn(async () => undefined) }));
vi.mock("~/env", async (original) => {
	const actual = await original<typeof import("~/env")>();
	return {
		...actual,
		env: new Proxy(actual.env, {
			get: (target, key) =>
				key === "ADVANCED_PROTECTION_ENABLED" || Reflect.get(target, key),
		}),
	};
});
vi.setConfig({ testTimeout: 60_000 });

const PASSWORD = "Correct horse 1";
const PROTECTED = "A brand new passphrase 7";

// The rollback test of the key tables needs them empty, and a worker's database
// outlives the file: leave no key rows behind.
afterAll(async () => {
	await adminDb.protectionKeyWrap.deleteMany({});
	await adminDb.protectionKeySet.deleteMany({});
});

let email: string;
beforeEach(() => {
	email = `${randomUUID()}@pg-test.invalid`;
});

const row = async () =>
	(
		await adminDb.account.findFirstOrThrow({
			where: { user: { email }, providerId: "credential" },
		})
	).password ?? "";
const userId = async () =>
	(await adminDb.user.findUniqueOrThrow({ where: { email } })).id;

type Account = { id: string; email: string };
const signedIn = async (): Promise<Account> => ({ id: await userId(), email });

/** The person's phone turns protection on: the web makes no keys. The shared flow over the real routes, with a session of its own. */
async function phoneTurnsOn(
	current: string,
	next = PROTECTED,
	over: {
		/** The server stores the keys, and its answer never comes. */
		isLost?: true;
		/** The code of the moment, for an account with two-factor. */
		code?: string;
	} = {},
) {
	const sends: number[] = [];
	await adminDb.user.update({
		where: { email },
		data: { emailVerified: true },
	});
	let cookie = "";
	const ask = async (path: string, body: object, key?: string) => {
		const res = await call(path, {
			method: "POST",
			headers: {
				...freshIp(),
				cookie,
				...(key ? { "idempotency-key": key } : {}),
			},
			body,
		});
		if (path.endsWith("/enable")) sends.push(res.status);
		if (res.status !== 200) throw new KeyFlowError("failed");
		return res.json();
	};
	const cookieOf = (res: Response) =>
		res.headers
			.getSetCookie()
			.map((c) => c.split(";")[0])
			.join("; ");
	const signIn = async (secret: string) => {
		const res = await authPost(
			"/sign-in/email",
			{ email, password: secret },
			{ "expo-origin": "retrospend://" },
		);
		cookie = cookieOf(res);
		const { twoFactorRedirect } = (await res.json()) as Record<string, unknown>;
		return twoFactorRedirect ? "twoFactor" : "signedIn";
	};
	const prelogin = async () => ({
		body: await ask("/auth/prelogin", { email }),
	});
	const none = async () => undefined;
	const ports: EnablePorts = {
		userId: await userId(),
		primitives: createWebPrimitives,
		prelogin,
		records: {
			seen: { has: async () => false, set: none },
			keys: { get: async () => null, set: none, forget: none },
		},
		enable: async (body, key) => {
			await ask("/me/protection/enable", body, key);
			if (over.isLost && sends.length === 1)
				throw new KeyFlowError("unavailable");
		},
		open: (body) => ask("/me/protection/keys/open", body),
		inTheWay: async () => null,
		signIn: async (secret) => ({ status: await signIn(secret) }),
		verifyCode: async (code) => {
			const res = await authPost(
				"/two-factor/verify-totp",
				{ code },
				{ cookie, "expo-origin": "retrospend://" },
			);
			if (res.status !== 200) return { status: "error", kind: "rejected" };
			cookie = cookieOf(res);
			return { status: "signedIn" };
		},
		newKey: randomUUID,
		replaces: () => false,
		remember: none,
	};
	const { makeKeys, save } = createEnableCallbacks(ports);
	const draft = await makeKeys();
	const typed = { next, current, code: over.code ?? null };
	if (over.isLost) {
		await expect(save(draft, typed)).rejects.toMatchObject({
			code: "unreachable",
		});
	}
	await save(draft, typed);
	draft.wipe();
	return sends;
}

/** One browser: what it stores, its session, and every request it makes. */
function browser() {
	const store = new Map<string, string>();
	const sent: { to: string; body: string }[] = [];
	let cookie = "";
	const signIn = async (address: string, password: string) => {
		const res = await authPost("/sign-in/email", { email: address, password });
		cookie = (res.headers.getSetCookie()[0] ?? "").split(";")[0] ?? "";
		const data = (await res.json()) as unknown;
		return (
			res.ok
				? { data, error: null }
				: { data: null, error: { status: res.status } }
		) satisfies AuthResult;
	};
	const context = async () => ({
		session: makeSession({ id: await userId() }),
		db: adminDb,
		headers: new Headers(freshIp()),
	});
	const deps = {
		paint: async () => undefined,
		primitives: createWebPrimitives,
		storage: {
			getItem: (k: string) => store.get(k) ?? null,
			setItem: (k: string, v: string) => void store.set(k, v),
			removeItem: (k: string) => void store.delete(k),
		},
		fetch: (async (url: string, init?: RequestInit) => {
			sent.push({ to: url, body: String(init?.body ?? "") });
			return call(url.replace("/api/v1", ""), {
				method: init?.method ?? "GET",
				headers: {
					...(init?.headers as Record<string, string>),
					...freshIp(),
					cookie,
				},
				...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
			});
		}) as typeof fetch,
		signIn: (address: string, secret: string) => {
			sent.push({ to: "sign-in", body: secret });
			return signIn(address, secret);
		},
		old: {
			signIn: (address: string, typed: string) => {
				sent.push({ to: "old sign-in", body: typed });
				return signIn(address, typed);
			},
			move: async (typed: string, credential: string) => {
				sent.push({ to: "move", body: typed });
				try {
					await createCallerFactory(profileRouter)(
						(await context()) as never,
					).moveSignIn({ currentPassword: typed, newPassword: credential });
				} catch (error) {
					// As the client reads it.
					if (error instanceof TRPCError)
						throw Object.assign(new Error("refused"), {
							data: { code: error.code },
						});
					throw error;
				}
			},
		},
	};
	return {
		deps,
		store,
		sent,
		typedTo: (password: string) =>
			sent.filter((s) => s.body.includes(password)).map((s) => s.to),
		signIn: async (password = PASSWORD) =>
			(await signInWithPassword(email, password, deps)).result.error === null,
		signUp: async (password = PASSWORD) => {
			const text = await newPasswordText(password, deps);
			const res = await authPost("/sign-up/email", {
				email,
				password: text,
				name: "Lucía",
				username: `l${randomBytes(6).toString("hex")}`,
			});
			expect(res.status).toBe(200);
		},
		change: async (current: string, next: string, account?: Account) =>
			createCallerFactory(profileRouter)(
				(await context()) as never,
			).changePassword(
				await (async () => {
					const text = await newPasswordText(next, deps);
					return {
						currentPassword: await sessionSecret(
							account ?? (await signedIn()),
							current,
							deps,
						),
						newPassword: text,
						confirmPassword: text,
					};
				})(),
			),
	};
}

const oldAccount = (password = PASSWORD) =>
	signUpOldAccount({
		body: {
			email,
			password,
			name: "Lucía",
			username: `l${randomBytes(6).toString("hex")}`,
		},
	});

describe("an old account", () => {
	it("moves at its first sign-in, and typed text goes to those two requests only, once", async () => {
		await oldAccount();
		const b = browser();
		expect(await b.signIn()).toBe(true);
		expect(formOf(await row())).toBe("argon2id");
		expect(await b.signIn()).toBe(true);
		expect(b.typedTo(PASSWORD)).toEqual(["old sign-in", "move"]);
	});

	it("is moved once by two tabs at the same time, and the password keeps working in both", async () => {
		await oldAccount();
		const [a, b] = [browser(), browser()];
		expect(await Promise.all([a.signIn(), b.signIn()])).toEqual([true, true]);
		expect(formOf(await row())).toBe("argon2id");
		const moves = await adminDb.eventLog.count({
			where: { userId: await userId(), eventType: "USER_UPDATED" },
		});
		expect(moves).toBe(1);
		expect(await a.signIn()).toBe(true);
		expect(await b.signIn()).toBe(true);
	});
});

describe("the phone's turn-on over the real routes", () => {
	it("whose answer was lost is found on the next try, with the same passwords typed, and sent once", async () => {
		await browser().signUp();
		expect(await phoneTurnsOn(PASSWORD, PROTECTED, { isLost: true })).toEqual([
			200,
		]);
		expect(await browser().signIn(PROTECTED)).toBe(true);
	});

	it("takes one two-factor code for the proof and for the send", async () => {
		const SECRET = "JBSWY3DPEHPK3PXP";
		await browser().signUp();
		const id = await userId();
		await adminDb.twoFactor.create({
			data: {
				id: randomUUID(),
				userId: id,
				secret: await symmetricEncrypt({
					key: (await auth.$context).secretConfig,
					data: SECRET,
				}),
				backupCodes: "[]",
				verified: true,
			},
		});
		await adminDb.user.update({
			where: { id },
			data: { twoFactorEnabled: true },
		});
		const { code } = await auth.api.generateTOTP({ body: { secret: SECRET } });
		expect(await phoneTurnsOn(PASSWORD, PROTECTED, { code })).toEqual([200]);
		expect(
			await adminDb.protectionKeySet.count({ where: { userId: id } }),
		).toBe(1);
	});
});

describe("a moved account", () => {
	it("whose phone turned protection on signs in with the new password, and then changes that", async () => {
		await oldAccount();
		const b = browser();
		await b.signIn();
		await phoneTurnsOn(PASSWORD);
		expect(formOf(await row())).toBe("keys");
		expect(await b.signIn(PROTECTED)).toBe(true);
		expect(await accountIsKeyed(email, { deps: b.deps })).toBe(true);
		const next = "Another passphrase 8";
		await rotatePassword(await userId(), email, PROTECTED, next, {
			deps: b.deps,
		});
		expect(await b.signIn(PROTECTED)).toBe(false);
		expect(await b.signIn(next)).toBe(true);
		for (const typed of [PROTECTED, next]) expect(b.typedTo(typed)).toEqual([]);
	});

	it("changes its password after signing in, and is not taken for a keyed one", async () => {
		await oldAccount();
		const b = browser();
		await b.signIn();
		await b.signIn();
		expect(await accountIsKeyed(email, { deps: b.deps })).toBe(false);
		await b.change(PASSWORD, "Battery staple 2");
		expect(await b.signIn()).toBe(false);
		expect(await b.signIn("Battery staple 2")).toBe(true);
	});

	it("whose email changed while this tab was open changes its password", async () => {
		await browser().signUp();
		const b = browser();
		await b.signIn();
		// What the tab's cached session still says.
		const cached = { id: await userId(), email };
		email = `${randomUUID()}@pg-test.invalid`;
		await adminDb.user.update({ where: { id: cached.id }, data: { email } });
		await b.change(PASSWORD, "Battery staple 2", cached);
		expect(await b.signIn("Battery staple 2")).toBe(true);
	});

	it("that lost its keys to a reset elsewhere is not a keyed one here any more", async () => {
		await browser().signUp();
		const b = browser();
		await b.signIn();
		await phoneTurnsOn(PASSWORD);
		// That ended this browser's session.
		expect(await b.signIn(PROTECTED)).toBe(true);
		expect(await accountIsKeyed(email, { deps: b.deps })).toBe(true);
		const elsewhere = browser();
		await createCallerFactory(authRouter)({
			session: null,
			db: adminDb,
			headers: new Headers(freshIp()),
		} as never).resetPassword({
			token: await issueLinkFor(await userId()),
			newPassword: await newPasswordText(PASSWORD, elsewhere.deps),
		});
		expect(await b.signIn()).toBe(true);
		expect(await accountIsKeyed(email, { deps: b.deps })).toBe(false);
		await b.change(PASSWORD, "Battery staple 2");
		expect(await b.signIn("Battery staple 2")).toBe(true);
	});
});

describe("an address with no account", () => {
	it("is tried, signs up in the same browser and signs in, and no typed text ever leaves", async () => {
		const b = browser();
		expect(await b.signIn()).toBe(false);
		expect(b.store.size).toBe(0);
		await b.signUp();
		expect(await b.signIn()).toBe(true);
		expect(b.typedTo(PASSWORD)).toEqual([]);
	});
});

describe("a password with accents, spaces at the ends and 255 characters", () => {
	const long = ` Ñandú É A1${"ü".repeat(243)} `;

	it("signs up and signs in, and is not the same without its spaces", async () => {
		expect(long).toHaveLength(255);
		const b = browser();
		await b.signUp(long);
		expect(await b.signIn(long)).toBe(true);
		expect(await b.signIn(long.trim())).toBe(false);
	});

	it("moves, and signs in after", async () => {
		await oldAccount(long);
		const b = browser();
		expect(await b.signIn(long)).toBe(true);
		expect(formOf(await row())).toBe("argon2id");
		expect(await b.signIn(long)).toBe(true);
		expect(b.typedTo(long)).toEqual(["old sign-in", "move"]);
	});
});

it("sends secrets of 32 bytes", async () => {
	const b = browser();
	await b.signUp();
	await b.signIn();
	const secret = b.sent.find((s) => s.to === "sign-in")?.body ?? "";
	expect(fromBase64Url(secret)).toHaveLength(32);
});
