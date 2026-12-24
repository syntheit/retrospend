/**
 * The two sign-in forms on Postgres, through the routes: what each stored row
 * lets in, what every password write stores, that the person can sign in
 * afterwards the way today's web does (`signsIn`: prelogin, then the derived
 * secret or the typed text), the move from the old form to the new one, and
 * the code typed text gets once an account has moved. The writes of an account
 * with protection keys are in ../protection-keys.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { signInSecret } from "@retrospend/crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { problemCode } from "~/server/api/error-formatter";
import { adminRouter } from "~/server/api/routers/admin";
import { authRouter } from "~/server/api/routers/auth";
import { profileRouter } from "~/server/api/routers/profile";
import { createCallerFactory } from "~/server/api/trpc";
import {
	call,
	expectProblem,
	sessionFor,
	webCookieFor,
} from "~/server/api/v1/core/__tests__/harness";
import { PASSWORD_CHECKING_PATHS } from "~/server/better-auth/password-tries";
import {
	accepts,
	authPost,
	deriveCredential,
	freshIp,
	madeCredential,
	signsIn,
} from "~/test/credentials";
import { approvedDeviceCode, deviceCodeRows } from "~/test/device-codes";
import { holdCredentialLock } from "~/test/locks";
import { adminDb, createTestUser } from "~/test/pg-harness";
import { stayInWindow } from "~/test/rate-window";
import { issueLinkFor } from "~/test/reset-links";
import { makeSession } from "~/test/trpc-test-utils";
import {
	formOf,
	keyedCredential,
	newCredential,
	oldCredential,
	type StoredCredential,
} from "./credential";
import { countOldSignIns, logOldSignIns } from "./old-rows";

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));
vi.mock("~/server/mailer", () => ({ sendEmail: vi.fn(async () => undefined) }));
// What the web slice turns off: these tests run both ways.
const typed = vi.hoisted(() => ({ accepted: true }));
vi.mock("./typed-new-password", () => ({
	acceptsTypedNewPassword: () => typed.accepted,
}));

const PASSWORD = "Correct horse 1";
const NEW_PASSWORD = "Battery staple 2";
const TRIES_WINDOW_MS = 15 * 60_000;

beforeEach(() => {
	typed.accepted = true;
});
// The rollback test of the key tables needs them empty, and a worker's database
// outlives the file: leave no key rows behind.
afterAll(async () => {
	await adminDb.protectionKeySet.deleteMany({});
});

const stored = async (userId: string) =>
	(
		await adminDb.account.findFirstOrThrow({
			where: { userId, providerId: "credential" },
		})
	).password ?? "";

/** An account whose row is exactly `password`. */
async function accountWith(password: StoredCredential) {
	const { user } = await createTestUser();
	await adminDb.account.create({
		data: {
			userId: user.id,
			accountId: user.id,
			providerId: "credential",
			password,
		},
	});
	return { id: user.id, email: user.email };
}
const oldAccount = async (password = PASSWORD) =>
	accountWith(await oldCredential(password));
async function movedAccount() {
	const credential = madeCredential();
	return {
		...(await accountWith(await newCredential(credential.text, "change"))),
		...credential,
	};
}
const giveKeySet = (userId: string) =>
	adminDb.protectionKeySet.create({
		data: {
			userId,
			kdfSalt: new Uint8Array(16).fill(1),
			kdfMemoryKiB: 65536,
			kdfPasses: 3,
			publicKey: new Uint8Array(32).fill(2),
		},
	});

const mobile = async (userId: string) => ({
	authorization: `Bearer ${await sessionFor(userId)}`,
	...freshIp(),
});
const post = (
	path: string,
	headers: Record<string, string>,
	body: unknown,
	method = "POST",
) => call(path, { method, headers, body, idempotent: true });

const publicCaller = () =>
	createCallerFactory(authRouter)({
		session: null,
		db: adminDb,
		headers: new Headers(freshIp()),
	} as never);
const sessions = (userId: string) =>
	adminDb.session.count({ where: { userId } });
/** What a refused tRPC call says, as the web reads it. */
const refusal = (run: Promise<unknown>) =>
	run.then(
		() => "done",
		(error) => problemCode(error) ?? error.code,
	);

describe("what a stored row lets in", () => {
	it("an old row: the typed password, never the stored value or a half of it", async () => {
		const a = await oldAccount();
		const row = await stored(a.id);
		expect(await accepts(a.email, PASSWORD)).toBe(true);
		for (const text of [row, ...row.split(":")])
			expect(await accepts(a.email, text)).toBe(false);
	});

	it("a moved row: the derived secret, never typed text, the stored value or its hash", async () => {
		const credential = await deriveCredential(PASSWORD);
		const a = await accountWith(await newCredential(credential.text, "change"));
		const row = await stored(a.id);
		const hash = row.split(":").at(-1) ?? "";
		expect(await accepts(a.email, credential.secret)).toBe(true);
		expect(await signsIn(a.email, PASSWORD)).toBe(true);
		for (const text of [
			PASSWORD,
			credential.text,
			row,
			hash,
			Buffer.from(hash, "hex").toString("base64url"),
		])
			expect(await accepts(a.email, text)).toBe(false);
	});
});

describe("sign-up over HTTP", () => {
	const signUp = async (password: string) => {
		const email = `${randomUUID()}@pg-test.invalid`;
		const res = await authPost("/sign-up/email", {
			email,
			password,
			name: "Lucía",
			username: `l${randomBytes(6).toString("hex")}`,
		});
		return { email, status: res.status, text: await res.text() };
	};
	const made = (email: string) => adminDb.user.findUnique({ where: { email } });

	it("stores a credential text in the new form, and the person signs in", async () => {
		const { email, status } = await signUp(
			(await deriveCredential(PASSWORD)).text,
		);
		expect(status).toBe(200);
		const user = await made(email);
		expect(formOf(await stored(user?.id ?? ""))).toBe("argon2id");
		expect(await signsIn(email, PASSWORD)).toBe(true);
		expect(await accepts(email, PASSWORD)).toBe(false);
	});

	it("takes typed text from today's web, and the person signs in", async () => {
		const { email, status } = await signUp(PASSWORD);
		expect(status).toBe(200);
		expect(formOf(await stored((await made(email))?.id ?? ""))).toBe("old");
		expect(await signsIn(email, PASSWORD)).toBe(true);
	});

	it("creates nothing for typed text once the path is closed", async () => {
		typed.accepted = false;
		const { email, status, text } = await signUp(PASSWORD);
		expect(status).toBe(400);
		expect(text).toContain("Reload the page and try again.");
		expect(await made(email)).toBeNull();
	});

	it("creates nothing for a bare 43-character secret or a broken credential text", async () => {
		const { secret, text } = madeCredential();
		for (const password of [secret, text.replace(":3:", ":2:"), `${text}A`]) {
			const { email, status } = await signUp(password);
			expect(status).toBe(400);
			expect(await made(email)).toBeNull();
		}
	});
});

describe("changing the password", () => {
	const change = async (id: string, body: unknown) =>
		post("/me/password", await mobile(id), body);

	it("an old account keeps the old form with typed text, and moves with a credential text", async () => {
		const a = await oldAccount();
		const first = await change(a.id, {
			currentPassword: PASSWORD,
			newPassword: NEW_PASSWORD,
		});
		expect(first.status).toBe(200);
		expect(formOf(await stored(a.id))).toBe("old");
		expect(await signsIn(a.email, NEW_PASSWORD)).toBe(true);

		const second = await change(a.id, {
			currentPassword: NEW_PASSWORD,
			newPassword: (await deriveCredential(PASSWORD)).text,
		});
		expect(second.status).toBe(200);
		expect(formOf(await stored(a.id))).toBe("argon2id");
		expect(await signsIn(a.email, PASSWORD)).toBe(true);
	});

	it("a moved account changes with its secret and a credential text", async () => {
		const a = await movedAccount();
		const res = await change(a.id, {
			currentPassword: a.secret,
			newPassword: (await deriveCredential(NEW_PASSWORD)).text,
		});
		expect(res.status).toBe(200);
		expect(await signsIn(a.email, NEW_PASSWORD)).toBe(true);
		expect(await accepts(a.email, a.secret)).toBe(false);
	});

	it("never takes a moved account back to the old form", async () => {
		const a = await movedAccount();
		const row = await stored(a.id);
		await expectProblem(
			await change(a.id, {
				currentPassword: a.secret,
				newPassword: NEW_PASSWORD,
			}),
			400,
			"typed_password_refused",
		);
		expect(await stored(a.id)).toBe(row);
	});

	it("refuses a bare secret as the new password", async () => {
		const a = await oldAccount();
		// The schema wants the three kinds of character, which this one has.
		const bare = signInSecret(Uint8Array.from({ length: 32 }, (_, i) => i));
		const res = await change(a.id, {
			currentPassword: PASSWORD,
			newPassword: bare,
		});
		await expectProblem(res, 400, "bad_request");
		expect(await signsIn(a.email, PASSWORD)).toBe(true);
	});
});

describe("resets", () => {
	it("the email reset stores a credential text in the new form and typed text in the old one", async () => {
		const a = await oldAccount();
		await publicCaller().resetPassword({
			token: await issueLinkFor(a.id),
			newPassword: (await deriveCredential(NEW_PASSWORD)).text,
		});
		expect(formOf(await stored(a.id))).toBe("argon2id");
		expect(await signsIn(a.email, NEW_PASSWORD)).toBe(true);
		// Today's reset page, on an account that moved.
		await publicCaller().resetPassword({
			token: await issueLinkFor(a.id),
			newPassword: PASSWORD,
		});
		expect(formOf(await stored(a.id))).toBe("old");
		expect(await signsIn(a.email, PASSWORD)).toBe(true);
	});

	it("the email reset takes no typed text once the path is closed, and keeps the link", async () => {
		typed.accepted = false;
		const a = await oldAccount();
		const token = await issueLinkFor(a.id);
		expect(
			await refusal(
				publicCaller().resetPassword({ token, newPassword: NEW_PASSWORD }),
			),
		).toBe("typed_password_refused");
		expect(
			await adminDb.passwordResetToken.count({ where: { userId: a.id } }),
		).toBe(1);
		expect(await accepts(a.email, PASSWORD)).toBe(true);
	});

	it("the admin reset stores the new form, and its password signs in", async () => {
		const a = await oldAccount();
		const { user: admin } = await createTestUser({ role: "ADMIN" });
		const caller = createCallerFactory(adminRouter)({
			session: makeSession({ id: admin.id, role: "ADMIN" }),
			db: adminDb,
			headers: new Headers(),
		} as never);
		const { newPassword } = await caller.resetPassword({ userId: a.id });
		expect(formOf(await stored(a.id))).toBe("argon2id");
		expect(await signsIn(a.email, newPassword)).toBe(true);
	});
});

describe("moving an old account", () => {
	const move = (
		userId: string,
		input: { currentPassword?: string; newPassword?: string } = {},
		sessionId: string = randomUUID(),
	) => {
		const { user } = makeSession({ id: userId }) as { user: object };
		return createCallerFactory(profileRouter)({
			session: { user, session: { id: sessionId } },
			db: adminDb,
			headers: new Headers(),
		} as never).moveSignIn({
			currentPassword: PASSWORD,
			newPassword: madeCredential().text,
			...input,
		});
	};

	it("stores the same password in the new form and signs nobody out", async () => {
		const a = await oldAccount();
		await sessionFor(a.id);
		await sessionFor(a.id, {});
		await approvedDeviceCode(a.id);
		await issueLinkFor(a.id);
		await move(a.id, { newPassword: (await deriveCredential(PASSWORD)).text });
		expect(formOf(await stored(a.id))).toBe("argon2id");
		expect(await sessions(a.id)).toBe(2);
		expect(await deviceCodeRows(a.id)).toBe(1);
		expect(
			await adminDb.passwordResetToken.count({ where: { userId: a.id } }),
		).toBe(1);
		expect(await signsIn(a.email, PASSWORD)).toBe(true);
		const log = await adminDb.eventLog.findMany({
			where: { userId: a.id, eventType: "USER_UPDATED" },
		});
		expect(log.map((l) => l.metadata)).toEqual([{ reason: "sign_in_moved" }]);
	});

	it("refuses a credential that was not made from that password, and changes nothing", async () => {
		const a = await oldAccount();
		const row = await stored(a.id);
		for (const newPassword of [
			(await deriveCredential(NEW_PASSWORD)).text,
			madeCredential().text,
		])
			expect(await refusal(move(a.id, { newPassword }))).toBe(
				"credential_mismatch",
			);
		expect(await stored(a.id)).toBe(row);
		expect(await accepts(a.email, PASSWORD)).toBe(true);
	});

	it("refuses a wrong password, and counts it as a try", async () => {
		stayInWindow(TRIES_WINDOW_MS);
		const a = await oldAccount();
		const row = await stored(a.id);
		const session = randomUUID();
		const wrong = () =>
			refusal(move(a.id, { currentPassword: "Wrong horse 1" }, session));
		for (let i = 0; i < 5; i++) expect(await wrong()).toBe("BAD_REQUEST");
		expect(await wrong()).toBe("TOO_MANY_REQUESTS");
		expect(await stored(a.id)).toBe(row);
	});

	it("refuses a keyed account and one that has moved, spending no try", async () => {
		stayInWindow(TRIES_WINDOW_MS);
		const keyed = await oldAccount();
		await giveKeySet(keyed.id);
		const moved = await movedAccount();
		const session = randomUUID();
		for (const [a, code] of [
			[keyed, "protected_password"],
			[moved, "CONFLICT"],
		] as const) {
			const row = await stored(a.id);
			for (let i = 0; i < 6; i++)
				expect(await refusal(move(a.id, {}, session))).toBe(code);
			expect(await stored(a.id)).toBe(row);
		}
	});

	it("refuses anything but a credential text", async () => {
		const a = await oldAccount();
		const row = await stored(a.id);
		const { secret, text } = madeCredential();
		for (const newPassword of [secret, PASSWORD, text.replace(":3:", ":2:")])
			expect(await refusal(move(a.id, { newPassword }))).toBe("BAD_REQUEST");
		expect(await stored(a.id)).toBe(row);
	});

	it("does not overwrite a password that was reset meanwhile", async () => {
		const a = await oldAccount();
		const reset = await oldCredential(NEW_PASSWORD);
		const { text } = await deriveCredential(PASSWORD);
		const outcome = await holdCredentialLock(
			a.id,
			async (tx) => {
				await tx.account.updateMany({
					where: { userId: a.id },
					data: { password: reset },
				});
			},
			() => refusal(move(a.id, { newPassword: text })),
		);
		expect(outcome).toBe("CONFLICT");
		expect(await stored(a.id)).toBe(reset);
	});
});

describe("typed text once an account has moved", () => {
	const ROUTES: [string, string, string, (typed: string) => unknown][] = [
		[
			"changing the password",
			"POST",
			"/me/password",
			(currentPassword) => ({
				currentPassword,
				newPassword: madeCredential().text,
			}),
		],
		[
			"changing the email",
			"PATCH",
			"/profile",
			(currentPassword) => ({
				currentPassword,
				email: `${randomUUID()}@pg-test.invalid`,
			}),
		],
		[
			"deleting the account",
			"POST",
			"/me/deletion",
			(password) => ({ password }),
		],
	];

	it.each(ROUTES)(
		"%s names it, spends no try, and still takes the secret",
		async (_name, method, path, body) => {
			stayInWindow(TRIES_WINDOW_MS);
			const a = await movedAccount();
			const headers = await mobile(a.id);
			for (let i = 0; i < 6; i++)
				await expectProblem(
					await post(path, headers, body(PASSWORD), method),
					400,
					"typed_password_refused",
				);
			expect((await post(path, headers, body(a.secret), method)).status).toBe(
				200,
			);
		},
	);

	it("a wrong secret is a wrong password, with a try spent", async () => {
		stayInWindow(TRIES_WINDOW_MS);
		const a = await movedAccount();
		const headers = await mobile(a.id);
		const wrong = () =>
			post("/me/deletion", headers, { password: madeCredential().secret });
		for (let i = 0; i < 5; i++)
			await expectProblem(await wrong(), 400, "bad_request");
		await expectProblem(await wrong(), 429, "rate_limited");
	});

	it("is refused on a keyed row too", async () => {
		const { secret } = madeCredential();
		const a = await accountWith(keyedCredential(secret));
		await giveKeySet(a.id);
		await expectProblem(
			await post("/me/deletion", await mobile(a.id), { password: PASSWORD }),
			400,
			"typed_password_refused",
		);
	});
});

describe("better-auth's own password checks", () => {
	it("the two-factor routes take the secret of a moved account and the typed password of an old one", async () => {
		const moved = await movedAccount();
		const old = await oldAccount();
		for (const [a, right, wrong] of [
			[moved, moved.secret, PASSWORD],
			[old, PASSWORD, moved.secret],
		] as const) {
			const cookie = await webCookieFor(a.id);
			const on = (password: string) =>
				authPost("/two-factor/enable", { password }, cookie);
			expect((await on(wrong)).status).toBe(400);
			expect((await on(right)).status).toBe(200);
		}
	});

	it("the two-factor routes name typed text on a moved account, and spend no try on it", async () => {
		stayInWindow(TRIES_WINDOW_MS);
		const a = await movedAccount();
		const cookie = await webCookieFor(a.id);
		for (const path of PASSWORD_CHECKING_PATHS) {
			const res = await authPost(path, { password: PASSWORD }, cookie);
			expect(res.status, path).toBe(400);
			expect(await res.json(), path).toMatchObject({
				code: "typed_password_refused",
			});
		}
		// Five more would have used up the session's tries.
		for (let i = 0; i < 5; i++)
			await authPost("/two-factor/enable", { password: PASSWORD }, cookie);
		const right = await authPost(
			"/two-factor/enable",
			{ password: a.secret },
			cookie,
		);
		expect(right.status).toBe(200);
	});
});

describe("the count of old accounts", () => {
	it("counts old rows only, and logs the number alone", async () => {
		const before = await countOldSignIns();
		const a = await oldAccount();
		await movedAccount();
		await accountWith(keyedCredential(madeCredential().secret));
		expect(await countOldSignIns()).toBe(before + 1);
		const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
		await logOldSignIns();
		const lines = log.mock.calls.map(String);
		log.mockRestore();
		expect(lines).toEqual([
			`[sign-in] accounts that still sign in with the typed password: ${before + 1}`,
		]);
		expect(lines[0]).not.toContain(a.id);
	});
});
