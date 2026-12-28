import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import { authRouter } from "~/server/api/routers/auth";
import { createCallerFactory } from "~/server/api/trpc";
import { newEmailChangeTokens } from "~/server/services/email-change-tokens";
import { freshIp } from "./credentials";
import { adminDb } from "./pg-harness";

/** Starts an email change for the user, with both links' tokens; `isDead` tries its confirm link. */
export async function startedEmailChange(userId: string) {
	const { confirm, stop, stored } = newEmailChangeTokens();
	const next = `${randomUUID()}@pg-test.invalid`;
	await adminDb.user.update({
		where: { id: userId },
		data: {
			pendingEmail: next,
			pendingEmailToken: stored,
			pendingEmailExpiresAt: new Date(Date.now() + 60 * 60_000),
		},
	});
	return {
		confirm,
		stop,
		next,
		isDead: async () => {
			const caller = createCallerFactory(authRouter)({
				session: null,
				db: adminDb,
				headers: new Headers(freshIp()),
			} as never);
			await expect(
				caller.confirmEmailChange({ token: confirm }),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			const row = await adminDb.user.findUniqueOrThrow({
				where: { id: userId },
				select: { pendingEmail: true },
			});
			expect(row.pendingEmail).toBeNull();
		},
	};
}
