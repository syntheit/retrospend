/**
 * What is good for one use, used by two at once or a second time: an invite
 * code, a project link and a two-factor code. sign-in-abuse has the same one
 * after the other.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { Client } from "pg";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { POST } from "~/app/api/trpc/[trpc]/route";
import { webOf } from "~/server/api/__tests__/web-route";
import { webCookieFor } from "~/server/api/v1/core/__tests__/harness";
import { auth } from "~/server/better-auth";
import { newCredential } from "~/server/services/auth/credential";
import { holdInvite } from "~/server/services/auth/invite-claim";
import { updateAppSettings } from "~/server/services/settings";
import { authPost, freshIp, madeCredential } from "~/test/credentials";
import { holdLock } from "~/test/locks";
import {
	adminDb,
	createTestUser,
	fixtureDb,
	superUrl,
} from "~/test/pg-harness";
import { closeGates, openGates, overlap } from "./overlap";

vi.setConfig({ testTimeout: 60_000 });

const sent = vi.hoisted(() => ({ cookie: "" }));
vi.mock("next/headers", () => ({
	headers: async () => new Headers({ cookie: sent.cookie }),
	cookies: async () => ({ get: () => undefined, getAll: () => [] }),
}));

beforeAll(async () => {
	// The first account of a server becomes its admin; none of these is it.
	await createTestUser();
	await createTestUser();
});

describe("an invite code", () => {
	const address = () => `${randomUUID()}@pg-test.invalid`;
	async function invited() {
		const { user } = await createTestUser();
		const invite = await adminDb.inviteCode.create({
			data: { code: randomBytes(4).toString("hex"), createdById: user.id },
		});
		sent.cookie = `retro_invite_code=${invite.code}`;
		return invite;
	}
	const username = () => `n${randomBytes(6).toString("hex")}`;
	const signUp = async (email: string, name = username()) => {
		await authPost("/sign-up/email", {
			email,
			password: madeCredential().text,
			name: "N",
			username: name,
		});
		return adminDb.user.count({ where: { email } });
	};
	const inviteNow = (id: string) =>
		adminDb.inviteCode.findUniqueOrThrow({ where: { id } });
	const holds = (id: string) =>
		adminDb.verification.findMany({
			where: { identifier: { contains: id } },
		});
	/** Two minutes and more later. */
	const holdIsOver = (id: string) =>
		adminDb.verification.updateMany({
			where: { identifier: { contains: id } },
			data: { createdAt: new Date(Date.now() - 121_000) },
		});
	/** The database refuses every new account until `run` is over. */
	async function refusingAccounts<T>(run: () => Promise<T>): Promise<T> {
		const client = new Client({ connectionString: superUrl() });
		await client.connect();
		try {
			await client.query(`
				CREATE FUNCTION no_account() RETURNS trigger LANGUAGE plpgsql AS $$
				BEGIN RAISE EXCEPTION 'no'; END $$;
				CREATE TRIGGER no_account BEFORE INSERT ON "user"
				FOR EACH ROW EXECUTE FUNCTION no_account()`);
			return await run();
		} finally {
			await client.query("DROP FUNCTION IF EXISTS no_account() CASCADE");
			await client.end();
		}
	}

	beforeEach(() => updateAppSettings({ inviteOnlyEnabled: true }));
	afterEach(async () => {
		await updateAppSettings({ inviteOnlyEnabled: false });
		sent.cookie = "";
	});

	it("makes one account of two sign-ups at once", async () => {
		const invite = await invited();
		const [a, b] = [address(), address()];
		const made = await holdLock(
			(tx) =>
				tx.$queryRaw`SELECT 1 FROM "invite_code" WHERE "id" = ${invite.id} FOR UPDATE`,
			() =>
				vi.waitFor(
					async () => {
						const [row] = await adminDb.$queryRaw<{ n: number }[]>`
							SELECT count(*)::int AS n FROM pg_stat_activity
							WHERE datname = current_database() AND wait_event_type = 'Lock'`;
						expect(row?.n).toBeGreaterThan(1);
					},
					{ timeout: 10_000 },
				),
			() => Promise.all([signUp(a), signUp(b)]),
		);
		expect(made[0] + made[1]).toBe(1);
		const winner = await adminDb.user.findFirstOrThrow({
			where: { email: { in: [a, b] } },
		});
		expect(await inviteNow(invite.id)).toMatchObject({
			usedById: winner.id,
			isActive: false,
		});
		expect(await holds(invite.id)).toEqual([]);
	});

	it("is not touched by a sign-up refused for its username or its address", async () => {
		const invite = await invited();
		const { user } = await createTestUser();
		const taken = username();
		await adminDb.user.update({
			where: { id: user.id },
			data: { username: taken },
		});
		expect(await signUp(address(), taken)).toBe(0);
		await signUp(user.email);
		expect(await holds(invite.id)).toEqual([]);
		expect(await signUp(address())).toBe(1);
	});

	it("is good again after a sign-up the database refused: at once for the same address, soon for another", async () => {
		for (const later of ["same", "another"]) {
			const invite = await invited();
			const email = address();
			expect(await refusingAccounts(() => signUp(email))).toBe(0);
			expect(await inviteNow(invite.id)).toMatchObject({
				usedById: null,
				usedAt: null,
				isActive: true,
			});
			if (later === "same") {
				expect(await signUp(email)).toBe(1);
				continue;
			}
			expect(await signUp(address())).toBe(0);
			await holdIsOver(invite.id);
			expect(await signUp(address())).toBe(1);
		}
	});

	it("tells whoever comes too late that the code is not valid any more", async () => {
		const invite = await invited();
		await holdInvite(invite.code, address());
		const late = await authPost("/sign-up/email", {
			email: address(),
			password: madeCredential().text,
			name: "N",
			username: username(),
		});
		expect(late.status).toBe(400);
		expect(await late.json()).toMatchObject({
			message: "This invite code is not valid any more",
		});
	});

	it("takes the address that holds it along when it is deleted", async () => {
		const invite = await invited();
		await holdInvite(invite.code, address());
		await updateAppSettings({ allowAllUsersToGenerateInvites: true });
		const web = await webOf(invite.createdById);
		const { status } = await web.call("invite.deleteUserCode", {
			id: invite.id,
		});
		expect(status).toBe(200);
		expect(await holds(invite.id)).toEqual([]);
	});

	it("is used when the server stopped between the account and the note of its use", async () => {
		const invite = await invited();
		const email = address();
		expect(await holdInvite(invite.code, email)).toBe(true);
		await holdIsOver(invite.id);
		// Its account, made a second after the hold.
		const { user } = await createTestUser();
		await adminDb.user.update({
			where: { id: user.id },
			data: { email, createdAt: new Date(Date.now() - 120_000) },
		});
		// Whenever the next one comes: better-auth deletes what has expired.
		const [hold] = await holds(invite.id);
		expect(Number(hold?.expiresAt)).toBeGreaterThan(Date.UTC(2100, 0));
		expect(JSON.stringify(hold)).not.toContain(email);
		expect(await signUp(address())).toBe(0);
		expect(await inviteNow(invite.id)).toMatchObject({
			usedById: user.id,
			isActive: false,
		});
	});
});

describe("a project link for one", () => {
	beforeAll(openGates);
	afterAll(closeGates);

	async function linkForOne() {
		const { user: owner } = await createTestUser();
		const project = await fixtureDb.project.create({
			data: { name: "Trip", createdById: owner.id },
		});
		const link = await adminDb.magicLink.create({
			data: { projectId: project.id, createdById: owner.id, maxUses: 1 },
		});
		return { projectId: project.id, linkId: link.id };
	}
	const members = (projectId: string) =>
		adminDb.projectParticipant.count({ where: { projectId } });
	const uses = async (id: string) =>
		(await adminDb.magicLink.findUniqueOrThrow({ where: { id } })).useCount;
	const join = async (id: string, linkId: string) =>
		(await webOf(id)).call("guest.joinWithAccount", { linkId });

	it("lets one of two accounts in, and tells the other what a used link says", async () => {
		const { projectId, linkId } = await linkForOne();
		const [a, b] = [
			(await createTestUser()).user,
			(await createTestUser()).user,
		];
		const r = await overlap(
			"",
			() => join(a.id, linkId),
			() => join(b.id, linkId),
		);
		expect([r.first.status, r.second.status]).toEqual([200, 404]);
		expect(await members(projectId)).toBe(1);
		expect(await uses(linkId)).toBe(1);
	});

	it("takes one account's two clicks for one", async () => {
		const { projectId, linkId } = await linkForOne();
		const { user } = await createTestUser();
		const r = await overlap(
			"",
			() => join(user.id, linkId),
			() => join(user.id, linkId),
		);
		expect([r.first.data, r.second.data]).toEqual([
			{ projectId, alreadyMember: false },
			{ projectId, alreadyMember: true },
		]);
		expect(await uses(linkId)).toBe(1);
	});

	it("lets one of two guests in", async () => {
		const { projectId, linkId } = await linkForOne();
		const register = (name: string) =>
			POST(
				new Request("http://localhost/api/trpc/guest.register", {
					method: "POST",
					headers: { "content-type": "application/json", ...freshIp() },
					body: JSON.stringify({
						json: { linkId, name, email: `${name}@pg-test.invalid` },
					}),
				}) as never,
			);
		const r = await overlap(
			"",
			() => register("ana"),
			() => register("beto"),
		);
		expect([r.first.status, r.second.status]).toEqual([200, 404]);
		expect(await members(projectId)).toBe(1);
		expect(await adminDb.guestSession.count({ where: { projectId } })).toBe(1);
	});
});

describe("a two-factor code", () => {
	afterEach(() => vi.useRealTimers());

	/** An account with two-factor on, at the first moment of a 30 second step. */
	async function guarded() {
		const { user } = await createTestUser();
		const { secret: password, text } = madeCredential();
		await adminDb.account.create({
			data: {
				userId: user.id,
				accountId: user.id,
				providerId: "credential",
				password: newCredential(text),
			},
		});
		const { cookie } = await webCookieFor(user.id);
		const on = await authPost("/two-factor/enable", { password }, { cookie });
		const { totpURI } = (await on.json()) as { totpURI: string };
		const row = await adminDb.twoFactor.findFirstOrThrow({
			where: { userId: user.id },
		});
		const secret = await symmetricDecrypt({
			key: (await auth.$context).secretConfig,
			data: row.secret,
		});
		vi.useFakeTimers({
			toFake: ["Date"],
			now: Math.ceil(Date.now() / 30_000) * 30_000,
		});
		const codeNow = async () =>
			(await auth.api.generateTOTP({ body: { secret } })).code;
		const verify = async (code: string, held: string) =>
			(await authPost("/two-factor/verify-totp", { code }, { cookie: held }))
				.status;
		expect(await verify(await codeNow(), cookie)).toBe(200);
		/** The password was right: what the browser holds until the code comes. */
		const challenge = async () =>
			(
				await authPost("/sign-in/email", { email: user.email, password })
			).headers
				.getSetCookie()
				.map((c) => c.split(";")[0] ?? "")
				.filter((c) => !c.endsWith("="))
				.join("; ");
		const signIn = async (code: string) => verify(code, await challenge());
		/** Off and on again in the same moment: another secret, or another form of it. */
		const renew = async (data = secret) => {
			await adminDb.twoFactor.update({
				where: { id: row.id },
				data: {
					secret: await symmetricEncrypt({
						key: (await auth.$context).secretConfig,
						data,
					}),
				},
			});
		};
		const scanned = new URL(totpURI).searchParams.get("secret");
		return { id: user.id, codeNow, verify, challenge, signIn, renew, scanned };
	}
	const pass = (ms: number) => vi.setSystemTime(Date.now() + ms);

	it("opens one sign-in, for as long as it is right; the next one opens the next", async () => {
		const a = await guarded();
		const code = await a.codeNow();
		// The one that turned two-factor on still signs in.
		expect(await a.signIn(code)).toBe(200);
		expect(await a.signIn(code)).toBe(401);
		// A step later the plugin still takes it.
		pass(30_000);
		expect(await a.signIn(code)).toBe(401);
		expect(await a.signIn(await a.codeNow())).toBe(200);
	});

	it("of a secret made anew is not the old one's", async () => {
		const a = await guarded();
		const code = await a.codeNow();
		expect(await a.signIn(code)).toBe(200);
		await a.renew();
		expect(await a.signIn(code)).toBe(200);
		expect(await a.signIn(code)).toBe(401);
	});

	it("of a secret in the form brought in from elsewhere opens nothing: it would not be spent", async () => {
		const a = await guarded();
		// The plugin takes this form too, and the same code for it.
		await a.renew(`base32:${a.scanned}`);
		expect(await a.signIn(await a.codeNow())).toBe(500);
	});

	it("opens one of two sign-ins at once", async () => {
		const a = await guarded();
		const [one, two] = [await a.challenge(), await a.challenge()];
		const code = await a.codeNow();
		const both = await Promise.all([a.verify(code, one), a.verify(code, two)]);
		expect(both.sort()).toEqual([200, 401]);
	});

	it("is spent for its own account only, and not by a wrong guess", async () => {
		const [a, b] = [await guarded(), await guarded()];
		const code = await b.codeNow();
		expect(await a.signIn(code)).toBe(401);
		expect(
			await adminDb.apiRateLimit.count({
				where: { key: { startsWith: `totp:${a.id}:` } },
			}),
		).toBe(0);
		expect(await b.signIn(code)).toBe(200);
	});
});
