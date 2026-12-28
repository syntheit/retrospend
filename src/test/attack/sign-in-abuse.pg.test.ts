/**
 * Everything that lets somebody in without the password in hand, or instead of
 * it: used a second time, used too late, used by another person, and guessed at
 * from many addresses. Reset links, reset codes and recovery have these in
 * reset-tokens, reset-code and recovery.pg.test.ts; here are the rest: the
 * two-factor challenge, the verification mail, invite codes, invite and claim
 * links, API keys and device codes.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { symmetricDecrypt } from "better-auth/crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { webOf } from "~/server/api/__tests__/web-route";
import {
	apiKeyFor,
	call,
	webCookieFor,
} from "~/server/api/v1/core/__tests__/harness";
import { auth } from "~/server/better-auth";
import { newCredential } from "~/server/services/auth/credential";
import { updateAppSettings } from "~/server/services/settings";
import { authPost, freshIp, madeCredential } from "~/test/credentials";
import { adminDb, createTestUser, fixtureDb } from "~/test/pg-harness";

vi.setConfig({ testTimeout: 60_000 });

const sentCookies = vi.hoisted(() => ({ cookie: "" }));
vi.mock("next/headers", () => ({
	headers: async () => new Headers({ cookie: sentCookies.cookie }),
	cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));

const PAST = new Date(Date.now() - 1_000);

/** Someone with a password; `secret` is what their device sends for it. */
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
	return { ...user, secret };
}
type Account = Awaited<ReturnType<typeof account>>;

/** The cookies an answer sets, as the next request sends them. */
const cookiesOf = (res: Response) =>
	res.headers
		.getSetCookie()
		.map((c) => c.split(";")[0] ?? "")
		.filter((c) => !c.endsWith("="))
		.join("; ");
const sessionsOf = (userId: string) =>
	adminDb.session.count({ where: { userId } });
const signIn = (a: Account) =>
	authPost("/sign-in/email", { email: a.email, password: a.secret });

beforeAll(async () => {
	// The first account of a server becomes its admin; none of these is it.
	await createTestUser();
	await createTestUser();
});

describe("a two-factor challenge", () => {
	/** An account with two-factor on, as its settings turn it on, and its codes. */
	async function guarded() {
		const a = await account();
		const { cookie } = await webCookieFor(a.id);
		const on = await authPost(
			"/two-factor/enable",
			{ password: a.secret },
			{ cookie },
		);
		const { totpURI, backupCodes } = (await on.json()) as {
			totpURI: string;
			backupCodes: string[];
		};
		const { secret: key } = await adminDb.twoFactor.findFirstOrThrow({
			where: { userId: a.id },
		});
		const context = await auth.$context;
		const secret = await symmetricDecrypt({
			key: context.secretConfig,
			data: key,
		});
		expect(totpURI).toContain("otpauth://totp/");
		const code = async () =>
			(await auth.api.generateTOTP({ body: { secret } })).code;
		const verified = await authPost(
			"/two-factor/verify-totp",
			{ code: await code() },
			{ cookie },
		);
		expect(verified.status, await verified.clone().text()).toBe(200);
		await adminDb.session.deleteMany({ where: { userId: a.id } });
		return { ...a, code, backupCodes };
	}
	/** The password was right: what the browser holds until the code comes. */
	async function challenge(a: Account) {
		const res = await signIn(a);
		expect(await res.clone().json()).toMatchObject({ twoFactorRedirect: true });
		return { cookie: cookiesOf(res) };
	}
	const answer = (code: string, headers: Record<string, string>) =>
		authPost("/two-factor/verify-totp", { code }, headers);
	/** As if the next 30 seconds had come: a code is good for one sign-in. */
	const nextCode = (a: Account) =>
		adminDb.apiRateLimit.deleteMany({
			where: { key: { startsWith: `totp:${a.id}:` } },
		});
	const wrongFor = async (a: { code: () => Promise<string> }) =>
		(await a.code()) === "000000" ? "111111" : "000000";

	it("gives no session before the code, and one for it", async () => {
		const a = await guarded();
		const asked = await challenge(a);
		expect(await sessionsOf(a.id)).toBe(0);
		expect((await call("/me", { headers: asked })).status).toBe(401);
		expect((await answer(await a.code(), asked)).status).toBe(200);
		expect(await sessionsOf(a.id)).toBe(1);
	});

	it("is not met by another person's code, nor by their session", async () => {
		const [a, b] = [await guarded(), await guarded()];
		const asked = await challenge(a);
		const theirs = await webCookieFor(b.id);
		expect((await answer(await b.code(), asked)).status).toBe(401);
		// Beside a session of their own the code is theirs, and so is what it opens.
		await answer(await b.code(), {
			cookie: `${theirs.cookie}; ${asked.cookie}`,
		});
		expect(await sessionsOf(a.id)).toBe(0);
	});

	it("is met once: sent again it opens nothing", async () => {
		const a = await guarded();
		const asked = await challenge(a);
		expect((await answer(await a.code(), asked)).status).toBe(200);
		expect((await answer(await a.code(), asked)).status).toBe(401);
		expect(await sessionsOf(a.id)).toBe(1);
	});

	it("is over after its time", async () => {
		const a = await guarded();
		const asked = await challenge(a);
		await adminDb.verification.updateMany({
			where: { value: a.id },
			data: { expiresAt: PAST },
		});
		expect((await answer(await a.code(), asked)).status).toBe(401);
		expect(await sessionsOf(a.id)).toBe(0);
	});

	it("takes five wrong codes, and then not the right one either", async () => {
		const a = await guarded();
		const asked = await challenge(a);
		for (let i = 0; i < 5; i++)
			expect((await answer(await wrongFor(a), asked)).status).toBe(401);
		expect((await answer(await a.code(), asked)).status).toBe(400);
		expect((await answer(await a.code(), asked)).status).toBe(401);
		expect(await sessionsOf(a.id)).toBe(0);
	});

	it("takes ten wrong codes of an account from however many addresses, and then none for 15 minutes", async () => {
		const a = await guarded();
		// Each request of authPost comes from an address of its own.
		for (let round = 0; round < 2; round++) {
			const asked = await challenge(a);
			for (let i = 0; i < 5; i++) await answer(await wrongFor(a), asked);
		}
		const next = await challenge(a);
		expect((await answer(await a.code(), next)).status).toBe(429);
		const { lockedUntil } = await adminDb.twoFactor.findFirstOrThrow({
			where: { userId: a.id },
		});
		const minutes = (Number(lockedUntil) - Date.now()) / 60_000;
		expect(minutes).toBeGreaterThan(14);
		expect(minutes).toBeLessThanOrEqual(15);
		await adminDb.twoFactor.updateMany({
			where: { userId: a.id },
			data: { lockedUntil: PAST },
		});
		await nextCode(a);
		expect((await answer(await a.code(), next)).status).toBe(200);
	});

	it("takes a backup code once, and nobody else's", async () => {
		const [a, b] = [await guarded(), await guarded()];
		const use = async (code = "") =>
			(
				await authPost(
					"/two-factor/verify-backup-code",
					{ code },
					await challenge(a),
				)
			).status;
		expect(await use(b.backupCodes[0])).toBe(401);
		expect(await use(a.backupCodes[0])).toBe(200);
		expect(await use(a.backupCodes[0])).toBe(401);
		expect(await sessionsOf(a.id)).toBe(1);
	});

	it("is not turned off by a stolen session that guesses at the password", async () => {
		const a = await guarded();
		const stolen = await webCookieFor(a.id);
		const off = (password: string) =>
			authPost("/two-factor/disable", { password }, stolen);
		for (let i = 0; i < 5; i++)
			expect((await off(madeCredential().secret)).status).toBe(400);
		expect((await off(a.secret)).status).toBe(429);
		const { twoFactorEnabled } = await adminDb.user.findUniqueOrThrow({
			where: { id: a.id },
		});
		expect(twoFactorEnabled).toBe(true);
	});
});

describe("a verification mail", () => {
	const mailed = async (email: string, expires: Date) => {
		const token = randomBytes(32).toString("hex");
		await adminDb.verificationToken.create({
			data: { identifier: email, token, expires },
		});
		return token;
	};
	const isVerified = async (id: string) =>
		(await adminDb.user.findUniqueOrThrow({ where: { id } })).emailVerified;
	const LATER = new Date(Date.now() + 60_000);

	it("verifies the address it went to, not the account that opens it, and works once", async () => {
		const [a, b] = [await account(), await account()];
		const token = await mailed(a.email, LATER);
		const asB = await webOf(b.id);
		expect((await asB.call("auth.verifyEmail", { token })).status).toBe(200);
		expect([await isVerified(a.id), await isVerified(b.id)]).toEqual([
			true,
			false,
		]);
		await adminDb.user.update({
			where: { id: a.id },
			data: { emailVerified: false },
		});
		expect((await asB.call("auth.verifyEmail", { token })).status).toBe(404);
		expect(await isVerified(a.id)).toBe(false);
	});

	it("is worth nothing after its day", async () => {
		const a = await account();
		const token = await mailed(a.email, PAST);
		const web = await webOf(a.id);
		expect((await web.call("auth.verifyEmail", { token })).status).toBe(404);
		expect(await isVerified(a.id)).toBe(false);
	});
});

describe("an invite code of a server that is by invitation", () => {
	async function withCode(more: object = {}) {
		const { user } = await createTestUser();
		return adminDb.inviteCode.create({
			data: {
				code: randomBytes(4).toString("hex").toUpperCase(),
				createdById: user.id,
				...more,
			},
		});
	}
	const signUp = async (code: string | null) => {
		sentCookies.cookie = code === null ? "" : `retro_invite_code=${code}`;
		const email = `${randomUUID()}@pg-test.invalid`;
		await authPost("/sign-up/email", {
			email,
			password: madeCredential().text,
			name: "Nueva",
			username: `n${randomBytes(6).toString("hex")}`,
		});
		return adminDb.user.findUnique({ where: { email } });
	};

	it("lets one person in: not a second one, not after its time, not when it was withdrawn, and nobody without one", async () => {
		await updateAppSettings({ inviteOnlyEnabled: true });
		try {
			const code = await withCode();
			const first = await signUp(code.code);
			expect(first).not.toBeNull();
			expect(
				await adminDb.inviteCode.findUnique({ where: { id: code.id } }),
			).toMatchObject({ usedById: first?.id, isActive: false });
			expect(await signUp(code.code)).toBeNull();
			expect(
				await signUp((await withCode({ expiresAt: PAST })).code),
			).toBeNull();
			expect(
				await signUp((await withCode({ isActive: false })).code),
			).toBeNull();
			const taken = await withCode({ usedById: first?.id });
			expect(await signUp(taken.code)).toBeNull();
			expect(await signUp("NOTACODE")).toBeNull();
			expect(await signUp(null)).toBeNull();
		} finally {
			await updateAppSettings({ inviteOnlyEnabled: false });
			sentCookies.cookie = "";
		}
	});
});

describe("links into a project", () => {
	async function shared(more: object = {}) {
		const owner = await account();
		const project = await fixtureDb.project.create({
			data: {
				name: "Trip",
				createdById: owner.id,
				participants: {
					create: {
						participantType: "user",
						participantId: owner.id,
						role: "ORGANIZER",
					},
				},
			},
		});
		const link = await adminDb.magicLink.create({
			data: { projectId: project.id, createdById: owner.id, ...more },
		});
		return { owner, project: project.id, link: link.id };
	}
	const isMember = async (projectId: string, participantId: string) =>
		(await adminDb.projectParticipant.count({
			where: { projectId, participantId },
		})) === 1;

	it("let in as many as they say, and nobody once they are used up, over or withdrawn", async () => {
		const join = async (linkId: string) => {
			const { id } = await account();
			const { status } = await (await webOf(id)).call("guest.joinWithAccount", {
				linkId,
			});
			return { id, status };
		};
		const once = await shared({ maxUses: 1 });
		const first = await join(once.link);
		expect(first.status).toBe(200);
		expect(await isMember(once.project, first.id)).toBe(true);
		for (const s of [
			once,
			await shared({ expiresAt: PAST }),
			await shared({ isActive: false }),
		]) {
			const late = await join(s.link);
			expect(late.status).toBe(404);
			expect(await isMember(s.project, late.id)).toBe(false);
		}
	});

	it("make one person of a ghost: the claim link is spent, over after its week, and dies when the person who made it loses the right to", async () => {
		const s = await shared();
		const ghostOf = async () => {
			const { id } = await fixtureDb.shadowProfile.create({
				data: { createdById: s.owner.id, name: "Beto" },
			});
			await adminDb.projectParticipant.create({
				data: {
					projectId: s.project,
					participantType: "shadow",
					participantId: id,
				},
			});
			const made = await (await webOf(s.owner.id)).call("claim.generateLink", {
				shadowId: id,
			});
			const { url } = made.data as { url: string };
			return { id, token: url.split("/").at(-1) ?? "" };
		};
		const claim = async (token: string) => {
			const { id } = await account();
			const { status } = await (await webOf(id)).call("claim.claimByToken", {
				token,
			});
			return { id, status };
		};
		const ghost = await ghostOf();
		const other = await ghostOf();
		// What one token says, with the signature of another.
		const [says] = other.token.split(".");
		const [, signature] = ghost.token.split(".");
		const forged = `${says}.${signature}`;
		expect((await claim(forged)).status).toBe(404);
		const beto = await claim(ghost.token);
		expect(beto.status).toBe(200);
		expect(await isMember(s.project, beto.id)).toBe(true);
		const again = await claim(ghost.token);
		expect(again.status).toBe(404);
		expect(await isMember(s.project, again.id)).toBe(false);

		// Changed since: that is how its maker takes a link back.
		const renamed = await ghostOf();
		await fixtureDb.shadowProfile.update({
			where: { id: renamed.id },
			data: { name: "Beto P." },
		});
		expect((await claim(renamed.token)).status).toBe(404);

		// Made eight days ago.
		vi.useFakeTimers({
			toFake: ["Date"],
			now: Date.now() - 8 * 86_400_000,
		});
		const old = await ghostOf().finally(() => vi.useRealTimers());
		const tooLate = await claim(old.token);
		expect(tooLate.status).toBe(400);
		expect(await isMember(s.project, tooLate.id)).toBe(false);

		await adminDb.projectParticipant.updateMany({
			where: { projectId: s.project, participantId: s.owner.id },
			data: { role: "VIEWER" },
		});
		const late = await claim(other.token);
		expect(late.status).toBe(404);
		expect(await isMember(s.project, late.id)).toBe(false);
	});
});

describe("an API key", () => {
	const reads = async (key: string) =>
		(await call("/me", { headers: { "x-api-key": key, ...freshIp() } })).status;

	it("opens nothing once it is over, switched off or deleted, or its person is", async () => {
		const ends: ((id: string, userId: string) => Promise<unknown>)[] = [
			(id) =>
				adminDb.apikey.update({ where: { id }, data: { expiresAt: PAST } }),
			(id) =>
				adminDb.apikey.update({ where: { id }, data: { enabled: false } }),
			(id) => adminDb.apikey.delete({ where: { id } }),
			(_, id) =>
				adminDb.user.update({ where: { id }, data: { isActive: false } }),
			(_, id) => adminDb.user.delete({ where: { id } }),
		];
		for (const end of ends) {
			const { id } = await account();
			const key = await apiKeyFor(id, ["read"]);
			expect(await reads(key)).toBe(200);
			const row = await adminDb.apikey.findFirstOrThrow({
				where: { referenceId: id },
			});
			await end(row.id, id);
			expect(await reads(key)).toBe(401);
		}
	});

	it("is made for the person who asks and with the scopes the server gives, whatever the body says", async () => {
		const [a, b] = [await account(), await account()];
		const { cookie } = await webCookieFor(a.id);
		const asks = {
			permissions: { scopes: ["admin", "write:money"] },
			userId: b.id,
			referenceId: b.id,
			remaining: 1_000_000,
			rateLimitEnabled: false,
		};
		await authPost("/api-key/create", { name: "all", ...asks }, { cookie });
		for (const [key, value] of Object.entries(asks))
			await authPost(
				"/api-key/create",
				{ name: key, [key]: value },
				{ cookie },
			);
		const made = await adminDb.apikey.findMany({
			where: { referenceId: { in: [a.id, b.id] } },
		});
		expect(made.filter((k) => k.referenceId === b.id)).toEqual([]);
		for (const { permissions } of made)
			expect(JSON.parse(permissions ?? "{}")).toEqual({ scopes: ["read"] });
	});

	it("is changed and deleted by its person alone", async () => {
		const [a, b] = [await account(), await account()];
		const key = await apiKeyFor(a.id, ["read"]);
		const row = () =>
			adminDb.apikey.findFirstOrThrow({ where: { referenceId: a.id } });
		const before = await row();
		const asB = await webCookieFor(b.id);
		for (const [path, body] of [
			["/api-key/update", { keyId: before.id, enabled: false }],
			["/api-key/update", { keyId: before.id, userId: a.id, name: "mine" }],
			["/api-key/delete", { keyId: before.id }],
		] as const)
			expect((await authPost(path, body, asB)).ok).toBe(false);
		expect(await row()).toEqual(before);
		expect(await reads(key)).toBe(200);
	});
});

describe("a device code", () => {
	const CLIENT = "retrospend-cli";
	const ask = async (more: object = {}) =>
		(await (
			await authPost("/device/code", {
				client_id: CLIENT,
				scope: "read",
				...more,
			})
		).json()) as { device_code: string; user_code: string };
	/** What polling gives; the pause between two polls is not waited out. */
	const poll = async (device_code: string, client_id = CLIENT) => {
		await adminDb.deviceCode.updateMany({
			where: { deviceCode: device_code },
			data: { lastPolledAt: null },
		});
		const res = await authPost("/device/token", {
			grant_type: "urn:ietf:params:oauth:grant-type:device_code",
			device_code,
			client_id,
		});
		const { error } = (await res.json()) as { error?: string };
		return res.ok ? "session" : error;
	};
	/** Someone opens the page with the code on it, and answers. */
	const decide = async (
		userId: string,
		userCode: string,
		what: "approve" | "deny",
	) => {
		const { cookie } = await webCookieFor(userId);
		const origin = new URL(auth.options.baseURL ?? "").origin;
		await auth.handler(
			new Request(`${origin}/api/auth/device?user_code=${userCode}`, {
				headers: { cookie, ...freshIp() },
			}),
		);
		return (await authPost(`/device/${what}`, { userCode }, { cookie })).status;
	};

	it("gives one session for one approval", async () => {
		const a = await account();
		const code = await ask();
		expect(await poll(code.device_code)).toBe("authorization_pending");
		expect(await decide(a.id, code.user_code, "approve")).toBe(200);
		const before = await sessionsOf(a.id);
		expect(await poll(code.device_code)).toBe("session");
		expect(await poll(code.device_code)).toBe("invalid_grant");
		expect(await sessionsOf(a.id)).toBe(before + 1);
	});

	it("gives none to another client, after a no, or after its half hour", async () => {
		const a = await account();
		const approved = await ask();
		await decide(a.id, approved.user_code, "approve");
		expect(await poll(approved.device_code, "retrospend-desktop")).toBe(
			"invalid_grant",
		);
		const denied = await ask();
		expect(await decide(a.id, denied.user_code, "deny")).toBe(200);
		expect(await poll(denied.device_code)).toBe("access_denied");
		await adminDb.deviceCode.updateMany({
			where: { deviceCode: approved.device_code },
			data: { expiresAt: PAST },
		});
		expect(await poll(approved.device_code)).toBe("expired_token");
	});

	it("is answered by the person it was opened by, and names nobody else", async () => {
		const [a, b] = [await account(), await account()];
		// Made out to Ana by a stranger: only she can say yes, and until then it is nothing.
		const aimed = await ask({ user_id: a.id });
		expect(await poll(aimed.device_code)).toBe("authorization_pending");
		expect(await decide(b.id, aimed.user_code, "approve")).toBe(403);
		expect(await poll(aimed.device_code)).toBe("authorization_pending");
		// Approved by Ana, Beto cannot take it over or undo it.
		const code = await ask();
		await decide(a.id, code.user_code, "approve");
		expect(await decide(b.id, code.user_code, "approve")).not.toBe(200);
		expect(await decide(b.id, code.user_code, "deny")).not.toBe(200);
		const before = await sessionsOf(b.id);
		expect(await poll(code.device_code)).toBe("session");
		expect(await sessionsOf(b.id)).toBe(before);
	});
});
