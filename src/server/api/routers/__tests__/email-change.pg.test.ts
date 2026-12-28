/**
 * An address on an account counts as proven only when its own mailbox answered:
 * the link mailed to the new address confirms a change, the one mailed to the
 * old address only stops it, and a change nobody confirmed collects nothing
 * that waits for the address.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { appRouter } from "~/server/api/root";
import { createCallerFactory, createTRPCContext } from "~/server/api/trpc";
import {
	apiKeyFor,
	asMobile,
	call,
	webCookieFor,
} from "~/server/api/v1/core/__tests__/harness";
import { setOneTimePassword } from "~/server/services/auth/one-time-password";
import {
	clearPendingEmailChange,
	NO_PENDING_CHANGE,
} from "~/server/services/email-change-tokens";
import { contactHashFor } from "~/server/services/keys/contact-hash";
import { lockCredential } from "~/server/services/protection-keys/password-writes";
import {
	authPost,
	deriveCredential,
	freshIp,
	madeCredential,
	signUpOldAccount,
} from "~/test/credentials";
import { startedEmailChange } from "~/test/email-change";
import { adminDb, createTestUser, fixtureDb } from "~/test/pg-harness";
import { endsWithProtectionOff } from "~/test/protected-accounts";
import { recoverable, storedHash } from "~/test/recoverable";
import { issueLinkFor } from "~/test/reset-links";

endsWithProtectionOff();

vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));
const mail = vi.hoisted(() => ({
	on: true,
	sent: [] as { to: string; html: string }[],
}));
vi.mock("~/server/lib/email-delivery", () => ({
	isEmailDeliveryEnabled: async () => mail.on,
}));
vi.mock("~/server/mailer", () => ({
	sendEmail: async (to: string, _subject: string, html: string) => {
		mail.sent.push({ to, html });
	},
}));

type Tx = Parameters<Parameters<typeof adminDb.$transaction>[0]>[0];

const PASSWORD = "Correct horse 1";
const createCaller = createCallerFactory(appRouter);

/** The API as a request with these headers gets it. */
const api = async (headers: Record<string, string> = {}) =>
	createCaller(
		await createTRPCContext({
			headers: new Headers({ ...freshIp(), ...headers }),
		}),
	);

const address = () => `${randomUUID()}@pg-test.invalid`;

async function account() {
	const email = address();
	const username = `e${randomBytes(6).toString("hex")}`;
	const { user } = await signUpOldAccount({
		body: { email, password: PASSWORD, name: "Lucía", username },
	});
	await adminDb.user.update({
		where: { id: user.id },
		data: { emailVerified: true },
	});
	mail.sent.length = 0;
	return { id: user.id, email, username, cookie: await webCookieFor(user.id) };
}

/** A guest and a ghost of somebody else, both with this address. */
async function waitingFor(email: string) {
	const { user } = await createTestUser();
	const project = await fixtureDb.project.create({
		data: { name: "Trip", createdById: user.id },
		select: { id: true },
	});
	const link = await adminDb.magicLink.create({
		data: { projectId: project.id, createdById: user.id },
	});
	const guest = await (await api()).guest.register({
		linkId: link.id,
		name: "Guest",
		email,
	});
	if (guest.resumeEmailSent) throw new Error("expected a new guest");
	const ghost = await fixtureDb.shadowProfile.create({
		data: {
			name: "Ghost",
			email,
			emailHash: await contactHashFor("shadow_profile", email),
			createdById: user.id,
		},
		select: { id: true },
	});
	return {
		/** Who holds the guest's place now, and whether the ghost still waits. */
		holders: async () => ({
			member: (
				await adminDb.projectParticipant.findFirstOrThrow({
					where: { projectId: project.id },
				})
			).participantId,
			// A claimed ghost is absorbed: its row goes.
			ghosts: await adminDb.shadowProfile.count({ where: { id: ghost.id } }),
		}),
		untouched: { member: guest.guestSessionId, ghosts: 1 },
		guests: () =>
			adminDb.guestSession.count({ where: { id: guest.guestSessionId } }),
	};
}

const identity = (id: string) =>
	adminDb.user.findUniqueOrThrow({
		where: { id },
		select: { email: true, emailVerified: true, pendingEmail: true },
	});

/** The token of the link in the one mail this address got. */
function tokenIn(to: string, page: "confirm-email" | "revert-email") {
	const mails = mail.sent.filter((m) => m.to === to);
	expect(mails).toHaveLength(1);
	const token = mails[0]?.html.match(
		new RegExp(`/auth/${page}\\?token=([0-9a-f]+)`),
	)?.[1];
	if (!token) throw new Error(`no ${page} link in the mail`);
	return token;
}

async function changing() {
	const a = await account();
	const next = address();
	const waiting = await waitingFor(next);
	await (await api(a.cookie)).profile.update({
		email: next,
		currentPassword: PASSWORD,
	});
	return {
		...a,
		next,
		waiting,
		confirm: tokenIn(next, "confirm-email"),
		revert: tokenIn(a.email, "revert-email"),
	};
}

const confirm = async (token: string) =>
	(await api()).auth.confirmEmailChange({ token });
const revert = async (token: string) =>
	(await api()).auth.revertEmailChange({ token });
const DEAD = {
	code: "NOT_FOUND",
	message: expect.stringMatching(/link does not work any more/),
};

// A later file's rollback test needs the key tables empty.
afterAll(async () => {
	await adminDb.protectionKeyWrap.deleteMany({});
	await adminDb.protectionKeySet.deleteMany({});
});
beforeEach(() => {
	mail.on = true;
	mail.sent.length = 0;
});

describe("an email change while the server sends mail", () => {
	it("is confirmed from the new mailbox, and then collects what waited for it", async () => {
		const c = await changing();
		expect(await identity(c.id)).toEqual({
			email: c.email,
			emailVerified: true,
			pendingEmail: c.next,
		});
		expect(await c.waiting.holders()).toEqual(c.waiting.untouched);
		await confirm(c.confirm);
		expect(await identity(c.id)).toEqual({
			email: c.next,
			emailVerified: true,
			pendingEmail: null,
		});
		expect(await c.waiting.holders()).toEqual({ member: c.id, ghosts: 0 });
	});

	it("is not confirmed by the link the old mailbox got", async () => {
		const c = await changing();
		await expect(confirm(c.revert)).rejects.toMatchObject(DEAD);
		expect(await identity(c.id)).toEqual({
			email: c.email,
			emailVerified: true,
			pendingEmail: c.next,
		});
		expect(await c.waiting.holders()).toEqual(c.waiting.untouched);
	});

	it("is stopped from the old mailbox, which ends the sessions and the confirm link", async () => {
		const c = await changing();
		await revert(c.revert);
		expect(await identity(c.id)).toEqual({
			email: c.email,
			emailVerified: true,
			pendingEmail: null,
		});
		expect(await adminDb.session.count({ where: { userId: c.id } })).toBe(0);
		await expect(confirm(c.confirm)).rejects.toMatchObject(DEAD);
		expect((await identity(c.id)).email).toBe(c.email);
	});

	it("is not stopped by the link the new mailbox got", async () => {
		const c = await changing();
		await expect(revert(c.confirm)).rejects.toMatchObject(DEAD);
		expect((await identity(c.id)).pendingEmail).toBe(c.next);
		expect(
			await adminDb.session.count({ where: { userId: c.id } }),
		).toBeGreaterThan(0);
	});

	it("is not confirmed once it was replaced", async () => {
		const c = await changing();
		await (await api(c.cookie)).profile.update({
			email: c.next,
			currentPassword: PASSWORD,
		});
		await expect(confirm(c.confirm)).rejects.toMatchObject(DEAD);
		expect((await identity(c.id)).email).toBe(c.email);
	});

	/** Runs `link` so that it reads the change before `first` is committed, and writes after. */
	async function behind(
		first: (tx: Tx) => Promise<unknown>,
		link: () => Promise<unknown>,
	) {
		let late: Promise<unknown> = Promise.resolve();
		await adminDb.$transaction(async (tx) => {
			await first(tx);
			late = link().then(
				() => "done",
				(error) => error,
			);
			await new Promise((r) => setTimeout(r, 500));
		});
		return late;
	}

	it("is not confirmed when it is stopped at the same moment", async () => {
		const c = await changing();
		const late = await behind(
			(tx) => tx.user.update({ where: { id: c.id }, data: NO_PENDING_CHANGE }),
			() => confirm(c.confirm),
		);
		expect(late).toMatchObject(DEAD);
		expect((await identity(c.id)).email).toBe(c.email);
	});

	it("is not reported as stopped when it is confirmed at the same moment", async () => {
		const c = await changing();
		const late = await behind(
			(tx) =>
				tx.user.update({
					where: { id: c.id },
					data: { ...NO_PENDING_CHANGE, email: c.next },
				}),
			() => revert(c.revert),
		);
		expect(late).toMatchObject(DEAD);
		expect((await identity(c.id)).email).toBe(c.next);
	});

	it("cannot be confirmed after its day, and can still be stopped", async () => {
		const c = await changing();
		await adminDb.user.update({
			where: { id: c.id },
			data: { pendingEmailExpiresAt: new Date(Date.now() - 1000) },
		});
		await expect(confirm(c.confirm)).rejects.toMatchObject(DEAD);
		await revert(c.revert);
		expect((await identity(c.id)).pendingEmail).toBeNull();
	});

	it("refuses both links of a change that was started before the links differed", async () => {
		const c = await changing();
		const token = randomBytes(32).toString("hex");
		await adminDb.user.update({
			where: { id: c.id },
			data: {
				pendingEmailToken: createHash("sha256").update(token).digest("hex"),
			},
		});
		await expect(confirm(token)).rejects.toMatchObject(DEAD);
		await expect(revert(token)).rejects.toMatchObject(DEAD);
		expect((await identity(c.id)).email).toBe(c.email);
	});
});

describe("an email change while the server sends no mail", () => {
	const ways = {
		"profile.update": async (
			a: Awaited<ReturnType<typeof account>>,
			email: string,
		) => {
			await (await api(a.cookie)).profile.update({
				email,
				currentPassword: PASSWORD,
			});
		},
		"PATCH /profile": async (
			a: Awaited<ReturnType<typeof account>>,
			email: string,
		) => {
			const res = await call("/profile", {
				method: "PATCH",
				headers: await asMobile(a.id),
				body: { email, currentPassword: PASSWORD },
				idempotent: true,
			});
			expect(res.status).toBe(200);
		},
	};
	for (const [way, change] of Object.entries(ways))
		it(`applies at once through ${way}, unproven, and collects nothing`, async () => {
			const a = await account();
			const next = address();
			const waiting = await waitingFor(next);
			mail.on = false;
			await change(a, next);
			expect(await identity(a.id)).toEqual({
				email: next,
				emailVerified: false,
				pendingEmail: null,
			});
			expect(await waiting.holders()).toEqual(waiting.untouched);
		});
});

describe("an email change that applies at once", () => {
	it("ends an older one that waits for its confirm", async () => {
		const c = await changing();
		mail.on = false;
		const at = address();
		await (await api(c.cookie)).profile.update({
			email: at,
			currentPassword: PASSWORD,
		});
		await expect(confirm(c.confirm)).rejects.toMatchObject(DEAD);
		await expect(revert(c.revert)).rejects.toMatchObject(DEAD);
		expect(await identity(c.id)).toEqual({
			email: at,
			emailVerified: false,
			pendingEmail: null,
		});
	});
});

describe("an email change whose password check meets a password write", () => {
	for (const on of [true, false])
		it(`writes nothing after it, with mail ${on ? "on" : "off"}`, async () => {
			const a = await account();
			const next = address();
			mail.on = on;
			let late: Promise<unknown> = Promise.resolve();
			// A request of its own: it is no part of the transaction it starts in.
			const outside = AsyncLocalStorage.snapshot();
			// The reset holds the credential row, so the check sees the old hash
			// and the write waits.
			await adminDb.$transaction(async (tx) => {
				await lockCredential(tx, a.id);
				late = outside(async () =>
					(await api(a.cookie)).profile.update({
						name: "Other",
						username: `n${randomBytes(6).toString("hex")}`,
						email: next,
						currentPassword: PASSWORD,
					}),
				).then(
					() => "done",
					(error) => error,
				);
				await new Promise((r) => setTimeout(r, 1_500));
				await tx.account.updateMany({
					where: { userId: a.id },
					data: { password: "another hash" },
				});
				await clearPendingEmailChange(tx, a.id);
			});
			expect(await late).toMatchObject({ code: "CONFLICT" });
			expect(await identity(a.id)).toEqual({
				email: a.email,
				emailVerified: true,
				pendingEmail: null,
			});
			expect(
				await adminDb.user.findUnique({
					where: { id: a.id },
					select: { name: true, username: true, lastUsernameChangeAt: true },
				}),
			).toEqual({
				name: "Lucía",
				username: a.username,
				lastUsernameChangeAt: null,
			});
			expect(mail.sent).toEqual([]);
		});
});

describe("an API token made before", () => {
	const tokens = (userId: string) =>
		adminDb.apikey.count({ where: { referenceId: userId } });
	const reads = async (key: string) =>
		(await call("/me", { headers: { "x-api-key": key, ...freshIp() } })).status;

	it("ends with an undo of the email change", async () => {
		const c = await changing();
		await confirm(c.confirm);
		const key = await apiKeyFor(c.id, ["read"]);
		expect(await reads(key)).toBe(200);
		await revert(c.revert);
		expect(await reads(key)).toBe(401);
		expect(await tokens(c.id)).toBe(0);
	});

	it("ends with a password reset, by link and by an admin, and only that person's", async () => {
		const other = await account();
		await apiKeyFor(other.id, ["read"]);
		const resets: Record<string, (id: string) => Promise<unknown>> = {
			link: async (id) =>
				(await api()).auth.resetPassword({
					token: await issueLinkFor(id),
					newPassword: madeCredential().text,
				}),
			admin: async (id) => {
				const { user } = await createTestUser({ role: "ADMIN" });
				await (await api(await webCookieFor(user.id))).admin.resetPassword({
					userId: id,
				});
			},
		};
		for (const reset of Object.values(resets)) {
			const a = await account();
			const key = await apiKeyFor(a.id, ["read"]);
			await reset(a.id);
			expect(await reads(key)).toBe(401);
			expect(await tokens(a.id)).toBe(0);
		}
		expect(await tokens(other.id)).toBe(1);
	});
});

describe("deleting an account", () => {
	const ways: Record<
		string,
		(id: string, cookie: Record<string, string>) => Promise<unknown>
	> = {
		"by its owner": async (_id, cookie) =>
			(await api(cookie)).user.deleteAccount({ password: PASSWORD }),
		"by an admin": async (id) => {
			const { user } = await createTestUser({ role: "ADMIN" });
			await (await api(await webCookieFor(user.id))).admin.deleteUser({
				userId: id,
			});
		},
	};
	for (const [way, remove] of Object.entries(ways))
		it(`${way} leaves the guest of an address it never proved`, async () => {
			const a = await account();
			const waiting = await waitingFor(a.email);
			await adminDb.user.update({
				where: { id: a.id },
				data: { emailVerified: false },
			});
			await remove(a.id, a.cookie);
			expect(await adminDb.user.count({ where: { id: a.id } })).toBe(0);
			expect(await waiting.holders()).toEqual(waiting.untouched);
			expect(await waiting.guests()).toBe(1);
		});

	it("removes the guest of its own proven address", async () => {
		const a = await account();
		const waiting = await waitingFor(a.email);
		await (await api(a.cookie)).user.deleteAccount({ password: PASSWORD });
		expect(await waiting.guests()).toBe(0);
	});
});

describe("user.updateProfile", () => {
	it("does not take a new address without the password", async () => {
		const a = await account();
		const next = address();
		const waiting = await waitingFor(next);
		const caller = await api(a.cookie);
		await expect(
			caller.user.updateProfile({
				name: "Lucía",
				username: a.username,
				email: next,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect((await identity(a.id)).email).toBe(a.email);
		expect(await waiting.holders()).toEqual(waiting.untouched);
	});
});

describe("a new password ends a pending email change", () => {
	type Changing = Awaited<ReturnType<typeof changing>>;
	const ways: Record<string, (c: Changing) => Promise<unknown>> = {
		"a reset by the mailed link": async (c) => {
			mail.sent.length = 0;
			await (await api()).auth.requestPasswordReset({ email: c.email });
			const token = mail.sent[0]?.html.match(/[?&]token=([\w-]+)/)?.[1];
			if (!token) throw new Error("no reset link in the mail");
			await (await api()).auth.resetPassword({
				token,
				newPassword: madeCredential().text,
			});
		},
		"an admin's reset": async (c) => {
			const { user } = await createTestUser({ role: "ADMIN" });
			await (await api(await webCookieFor(user.id))).admin.resetPassword({
				userId: c.id,
			});
		},
		"a change while signed in": async (c) => {
			const password = madeCredential().text;
			await (await api(c.cookie)).profile.changePassword({
				currentPassword: PASSWORD,
				newPassword: password,
				confirmPassword: password,
			});
		},
		"user.updateProfile": async (c) => {
			await (await api(c.cookie)).user.updateProfile({
				name: "Lucía",
				username: c.username,
				email: c.email,
				password: madeCredential().text,
				currentPassword: PASSWORD,
			});
		},
		"the owner's script": (c) =>
			setOneTimePassword({ email: c.email, form: "argon2id" }),
	};
	for (const [way, set] of Object.entries(ways))
		it(`${way}: both links are dead`, async () => {
			const c = await changing();
			await set(c);
			await expect(confirm(c.confirm)).rejects.toMatchObject(DEAD);
			await expect(revert(c.revert)).rejects.toMatchObject(DEAD);
			expect(await identity(c.id)).toEqual({
				email: c.email,
				emailVerified: true,
				pendingEmail: null,
			});
		});

	it("a confirm that meets a password write waits for it, and is dead after it", async () => {
		const c = await changing();
		// Older accounts are keyed by the address, so a confirm writes both rows.
		await adminDb.account.updateMany({
			where: { userId: c.id },
			data: { accountId: c.email },
		});
		let late: Promise<unknown> = Promise.resolve();
		await adminDb.$transaction(async (tx) => {
			await lockCredential(tx, c.id);
			late = confirm(c.confirm).then(
				() => "done",
				(error) => error,
			);
			await new Promise((r) => setTimeout(r, 500));
			await clearPendingEmailChange(tx, c.id);
		});
		expect(await late).toMatchObject(DEAD);
		expect((await identity(c.id)).email).toBe(c.email);
	});

	it("the move to a derived sign-in is no new password: the change goes on", async () => {
		const c = await changing();
		const { text } = await deriveCredential(PASSWORD);
		await (await api(c.cookie)).profile.moveSignIn({
			currentPassword: PASSWORD,
			newPassword: text,
		});
		await confirm(c.confirm);
		expect((await identity(c.id)).email).toBe(c.next);
	});
});

describe("an undo from the old mailbox after the confirm", () => {
	type Changed = Awaited<ReturnType<typeof changed>>;
	async function changed() {
		const c = await changing();
		await confirm(c.confirm);
		return { ...c, cookie: await webCookieFor(c.id) };
	}
	/** Another confirmed change of the same account, and its two links. */
	async function changeAgain(c: Changed, from: string, to = address()) {
		mail.sent.length = 0;
		await (await api(c.cookie)).profile.update({
			email: to,
			currentPassword: PASSWORD,
		});
		const links = {
			next: to,
			confirm: tokenIn(to, "confirm-email"),
			revert: tokenIn(from, "revert-email"),
		};
		await confirm(links.confirm);
		return links;
	}
	const rows = (userId: string) =>
		adminDb.emailChangeUndo.count({ where: { userId } });

	it("brings the old address back, signs everyone out and tells the dropped address", async () => {
		const c = await changed();
		await adminDb.user.update({
			where: { id: c.id },
			data: { twoFactorEnabled: true },
		});
		await issueLinkFor(c.id);
		mail.sent.length = 0;
		expect(await revert(c.revert)).toEqual({
			success: true,
			outcome: "undone",
			email: c.email,
			needsRecoveryKey: false,
		});
		expect(await identity(c.id)).toEqual({
			email: c.email,
			emailVerified: true,
			pendingEmail: null,
		});
		expect(await adminDb.session.count({ where: { userId: c.id } })).toBe(0);
		expect(
			await adminDb.passwordResetToken.count({ where: { userId: c.id } }),
		).toBe(0);
		expect(
			await adminDb.user.findUniqueOrThrow({
				where: { id: c.id },
				select: { twoFactorEnabled: true },
			}),
		).toEqual({ twoFactorEnabled: true });
		expect(mail.sent.map((m) => m.to)).toEqual([c.next]);
		// What moved with the new address stays with the account.
		expect(await c.waiting.holders()).toEqual({ member: c.id, ghosts: 0 });
		// And the way on: the old address gets the normal reset link.
		mail.sent.length = 0;
		await (await api()).auth.requestPasswordReset({ email: c.email });
		expect(mail.sent.map((m) => m.to)).toEqual([c.email]);
	});

	it("and a password reset leave two-factor in the way of whoever reads the old mailbox", async () => {
		const c = await changed();
		const signIn = (password: string) =>
			authPost("/sign-in/email", { email: c.email, password });
		const enabled = await authPost(
			"/two-factor/enable",
			{ password: PASSWORD },
			c.cookie,
		);
		expect(enabled.status).toBe(200);
		await adminDb.twoFactor.updateMany({
			where: { userId: c.id },
			data: { verified: true },
		});
		await adminDb.user.update({
			where: { id: c.id },
			data: { twoFactorEnabled: true },
		});

		await revert(c.revert);
		const password = madeCredential();
		await (await api()).auth.resetPassword({
			token: await issueLinkFor(c.id),
			newPassword: password.text,
		});
		const asked = await signIn(password.secret);
		expect(asked.status).toBe(200);
		expect(await asked.json()).toMatchObject({ twoFactorRedirect: true });
		expect(asked.headers.get("set-cookie")).not.toMatch(
			/session_token=[^;]{10}/,
		);
		expect(await adminDb.session.count({ where: { userId: c.id } })).toBe(0);
	});

	it("works once, also when the link is opened twice at the same moment", async () => {
		const c = await changed();
		// Both read the link before either may write.
		const opened: Promise<unknown>[] = [];
		await adminDb.$transaction(async (tx) => {
			await lockCredential(tx, c.id);
			opened.push(revert(c.revert), revert(c.revert));
			for (const one of opened) one.catch(() => undefined);
			await new Promise((r) => setTimeout(r, 500));
		});
		const both = await Promise.allSettled(opened);
		expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
		await expect(revert(c.revert)).rejects.toMatchObject(DEAD);
	});

	it("ends after 7 days", async () => {
		const c = await changed();
		const row = await adminDb.emailChangeUndo.findFirstOrThrow({
			where: { userId: c.id },
		});
		expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBe(
			7 * 24 * 60 * 60_000,
		);
		await adminDb.emailChangeUndo.updateMany({
			where: { userId: c.id },
			data: { expiresAt: new Date(Date.now() - 1000) },
		});
		await expect(revert(c.revert)).rejects.toMatchObject(DEAD);
		expect((await identity(c.id)).email).toBe(c.next);
	});

	it("outlives a second change, a new password and a change under way, and ends them", async () => {
		const c = await changed();
		const second = await changeAgain(c, c.next);
		const password = madeCredential().text;
		await (await api(c.cookie)).profile.changePassword({
			currentPassword: PASSWORD,
			newPassword: password,
			confirmPassword: password,
		});
		const third = await startedEmailChange(c.id);
		await revert(c.revert);
		expect((await identity(c.id)).email).toBe(c.email);
		await third.isDead();
		// The address in between cannot undo the undo.
		await expect(revert(second.revert)).rejects.toMatchObject(DEAD);
		expect((await identity(c.id)).email).toBe(c.email);
		expect(await rows(c.id)).toBe(0);
	});

	it("of a later change leaves the older mailbox its own way back", async () => {
		const c = await changed();
		const second = await changeAgain(c, c.next);
		await revert(second.revert);
		expect((await identity(c.id)).email).toBe(c.next);
		await revert(c.revert);
		expect((await identity(c.id)).email).toBe(c.email);
	});

	it("is not needed after a change back to the old address, which leaves the other mailbox none", async () => {
		const c = await changed();
		const back = await changeAgain(c, c.next, c.email);
		expect((await identity(c.id)).email).toBe(c.email);
		await expect(revert(back.revert)).rejects.toMatchObject(DEAD);
		await expect(revert(c.revert)).rejects.toMatchObject(DEAD);
		expect((await identity(c.id)).email).toBe(c.email);
	});

	it("keeps the old address from everyone else until then", async () => {
		const c = await changed();
		const signUp = () =>
			authPost("/sign-up/email", {
				email: c.email,
				password: madeCredential().text,
				name: "Other",
				username: `o${randomBytes(6).toString("hex")}`,
			});
		expect((await signUp()).status).toBe(422);
		const other = await account();
		const take = async () =>
			(await api(other.cookie)).profile.update({
				email: c.email,
				currentPassword: PASSWORD,
			});
		await expect(take()).rejects.toMatchObject({ code: "CONFLICT" });
		// A change to it that is already under way is refused at its confirm.
		const under = await startedEmailChange(other.id);
		await adminDb.user.update({
			where: { id: other.id },
			data: { pendingEmail: c.email },
		});
		await expect(confirm(under.confirm)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect((await identity(other.id)).email).toBe(other.email);

		await adminDb.emailChangeUndo.updateMany({
			where: { userId: c.id },
			data: { expiresAt: new Date(Date.now() - 1000) },
		});
		expect((await signUp()).status).toBe(200);
	});

	it("answers for a held address what it answers for one in use, whatever else is wrong", async () => {
		const c = await changed();
		const signUp = async (email: string, more: Record<string, unknown>) => {
			const res = await authPost("/sign-up/email", {
				email,
				password: madeCredential().text,
				name: "Other",
				username: "fine",
				...more,
			});
			return { status: res.status, body: await res.text() };
		};
		for (const more of [
			{},
			{ username: "not fine" },
			{ username: c.username },
			{ name: "" },
		]) {
			const inUse = await signUp(c.next, more);
			expect(inUse.status).toBe(422);
			expect(await signUp(c.email, more)).toEqual(inUse);
		}
	});

	it("holds no address the account never proved: its owner signs up, and the link still works until then", async () => {
		const squatted = address();
		const { user } = await signUpOldAccount({
			body: {
				email: squatted,
				password: PASSWORD,
				name: "Squatter",
				username: `s${randomBytes(6).toString("hex")}`,
			},
		});
		expect((await identity(user.id)).emailVerified).toBe(false);
		mail.sent.length = 0;
		const own = address();
		await (await api(await webCookieFor(user.id))).profile.update({
			email: own,
			currentPassword: PASSWORD,
		});
		const link = tokenIn(squatted, "revert-email");
		await confirm(tokenIn(own, "confirm-email"));
		expect(await rows(user.id)).toBe(1);
		const res = await authPost("/sign-up/email", {
			email: squatted,
			password: madeCredential().text,
			name: "Owner",
			username: `o${randomBytes(6).toString("hex")}`,
		});
		expect(res.status).toBe(200);
		await expect(revert(link)).rejects.toMatchObject({ code: "CONFLICT" });
	});

	it("changes nothing when another account has the old address all the same", async () => {
		const c = await changed();
		const { user } = await createTestUser();
		await adminDb.user.update({
			where: { id: user.id },
			data: { email: c.email },
		});
		const sessions = await adminDb.session.count({ where: { userId: c.id } });
		await expect(revert(c.revert)).rejects.toMatchObject({ code: "CONFLICT" });
		expect((await identity(c.id)).email).toBe(c.next);
		expect(await adminDb.session.count({ where: { userId: c.id } })).toBe(
			sessions,
		);
		expect(await rows(c.id)).toBe(1);
	});

	it("leaves the keys and the password of a protected account alone, and says it needs the recovery key", async () => {
		const k = await recoverable({ state: "ON" });
		const change = await startedEmailChange(k.id);
		await confirm(change.confirm);
		const sealed = async () => ({
			set: await adminDb.protectionKeySet.findUniqueOrThrow({
				where: { userId: k.id },
			}),
			wraps: await adminDb.protectionKeyWrap.findMany({
				where: { userId: k.id },
				orderBy: { id: "asc" },
			}),
			hash: await storedHash(k.id),
			state: (
				await adminDb.user.findUniqueOrThrow({
					where: { id: k.id },
					select: { protectionState: true },
				})
			).protectionState,
		});
		const before = await sealed();
		expect(await revert(change.stop)).toMatchObject({
			outcome: "undone",
			email: k.email,
			needsRecoveryKey: true,
		});
		expect(await sealed()).toEqual(before);
		// The link a reset request mails now does not reach the plain reset.
		const token = await issueLinkFor(k.id);
		await expect(
			(await api()).auth.resetPassword({
				token,
				newPassword: madeCredential().text,
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(await sealed()).toEqual(before);
	});
});
