/**
 * How a guest gets into their session, on real Postgres through the guest
 * procedures: the token is stored as a hash only, and the link mailed to
 * somebody who joined before works once and for an hour.
 */
import { createHash, randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { guestRouter } from "~/server/api/routers/guest";
import { sharedTransactionRouter } from "~/server/api/routers/shared-transaction";
import { createCallerFactory } from "~/server/api/trpc";
import {
	namedUser,
	type TestUser,
} from "~/server/services/project/__tests__/trip-fixture";
import { adminDb } from "~/test/pg-harness";

const mail = vi.hoisted(() => ({ sent: [] as string[] }));
vi.mock("~/server/mailer", () => ({
	sendEmail: vi.fn(async (_to: string, _subject: string, html: string) => {
		mail.sent.push(html);
	}),
}));
vi.mock("~/server/lib/email-delivery", () => ({
	isEmailDeliveryEnabled: async () => true,
}));

const sha256 = (text: string) =>
	createHash("sha256").update(text).digest("hex");

/** Every call from an address of its own, so no request limit is met. */
let calls = 0;
const visitor = () =>
	createCallerFactory(guestRouter)({
		db: adminDb,
		session: null,
		headers: new Headers({ "x-forwarded-for": `198.51.100.${++calls}` }),
	});
const answerTo = (token: string) =>
	createCallerFactory(sharedTransactionRouter)({
		db: adminDb,
		session: null,
		headers: new Headers({ "x-guest-token": token }),
	}).canModify({ transactionId: "none" });

describe("a guest's session", () => {
	let ana: TestUser;
	let linkId: string;
	let email: string;
	beforeEach(async () => {
		mail.sent.length = 0;
		ana = await namedUser("Ana");
		const project = await adminDb.project.create({
			data: { name: "Asado", createdById: ana.user.id },
		});
		linkId = (
			await adminDb.magicLink.create({
				data: {
					id: randomUUID(),
					projectId: project.id,
					roleGranted: "CONTRIBUTOR",
					createdById: ana.user.id,
				},
			})
		).id;
		email = `gus-${randomUUID()}@pg-test.invalid`;
	});

	const register = () => visitor().register({ linkId, name: "Gus", email });
	const joined = async () => {
		const out = await register();
		if (out.resumeEmailSent) throw new Error("mailed instead of joined");
		return out;
	};
	const storedToken = async (id: string) =>
		(await adminDb.guestSession.findUniqueOrThrow({ where: { id } }))
			.sessionToken;
	/** Joins, joins again with the same address and reads the mailed link. */
	const mailedToken = async () => {
		const first = await joined();
		expect((await register()).resumeEmailSent).toBe(true);
		const token = /guestResume=([0-9a-f]{64})/.exec(mail.sent[0] ?? "")?.[1];
		if (!token) throw new Error("no link in the mail");
		return { first, token };
	};

	it("keeps the token as a hash only", async () => {
		const { sessionToken, guestSessionId } = await joined();
		expect(sessionToken).toMatch(/^[0-9a-f]{64}$/);
		expect(await storedToken(guestSessionId)).toBe(sha256(sessionToken));
	});

	it("opens again through the mailed link, which ends the old token", async () => {
		const { first, token } = await mailedToken();
		const again = await visitor().resume({ token });
		expect(again.guestSessionId).toBe(first.guestSessionId);
		expect(await storedToken(first.guestSessionId)).toBe(
			sha256(again.sessionToken),
		);
		await expect(answerTo(first.sessionToken)).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
	});

	it("opens once per link", async () => {
		const { first, token } = await mailedToken();
		const again = await visitor().resume({ token });
		await expect(visitor().resume({ token })).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "This link is invalid or has expired",
		});
		expect(await storedToken(first.guestSessionId)).toBe(
			sha256(again.sessionToken),
		);
	});

	it("does not open an hour after the mail", async () => {
		const { first, token } = await mailedToken();
		const stored = { token: sha256(token) };
		const { expires } = await adminDb.verificationToken.findUniqueOrThrow({
			where: stored,
		});
		// One hour, less the time since the mail.
		const left = expires.getTime() - Date.now();
		expect(left).toBeLessThanOrEqual(3_600_000);
		expect(left).toBeGreaterThan(3_500_000);

		await adminDb.verificationToken.update({
			where: stored,
			data: { expires: new Date(Date.now() - 1) },
		});
		await expect(visitor().resume({ token })).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "This link is invalid or has expired",
		});
		expect(await storedToken(first.guestSessionId)).toBe(
			sha256(first.sessionToken),
		);
	});
});
