import { randomBytes } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { hashToken } from "~/server/lib/tokens";
import type { Prisma } from "~prisma";

/**
 * The two links of an email change, and the one owner of how they are stored
 * and looked up. The new mailbox gets the confirm token and the old one the
 * stop token. They are drawn apart, so neither mailbox can do the other's part.
 * `pendingEmailToken` keeps both hashes, "<confirm>:<stop>", and a token only
 * matches in its own place. A value of the old form (one hash, no colon)
 * matches neither, so links mailed before this are dead.
 */
export function newEmailChangeTokens() {
	const confirm = randomBytes(32).toString("hex");
	const stop = randomBytes(32).toString("hex");
	return {
		confirm,
		stop,
		stored: `${hashToken(confirm)}:${hashToken(stop)}`,
	};
}

/** Finds the change this token, from the new mailbox, confirms. */
export const confirmedBy = (token: string) => ({
	pendingEmailToken: { startsWith: `${hashToken(token)}:` },
});

/** Finds the change this token, from the old mailbox, stops. */
export const stoppedBy = (token: string) => ({
	pendingEmailToken: { endsWith: `:${hashToken(token)}` },
});

/** What a user row holds when no email change is pending. */
export const NO_PENDING_CHANGE = {
	pendingEmail: null,
	pendingEmailToken: null,
	pendingEmailExpiresAt: null,
} as const;

/**
 * Ends the user's pending email change, so neither of its links works: when
 * the person cancels it, and with every new password (in that transaction).
 * Someone who knew the old password may have started it to their own mailbox,
 * and it would outlive the password. Writes, and locks, nothing when none is
 * pending.
 */
export async function clearPendingEmailChange(
	client: Pick<Prisma.TransactionClient, "user">,
	userId: string,
): Promise<void> {
	await client.user.updateMany({
		where: { id: userId, pendingEmail: { not: null } },
		data: NO_PENDING_CHANGE,
	});
}

/** The stop token's hash inside a stored value, for the undo after a confirm. */
export const stopHashOf = (stored: string): string =>
	stored.slice(stored.indexOf(":") + 1);

/** The confirm page shows this text. */
export const deadConfirmLink = () =>
	new TRPCError({
		code: "NOT_FOUND",
		message:
			"This link does not work any more. In your profile, cancel the pending change and start it again.",
	});

/** The old mailbox's page words it by its code. */
export const deadStopLink = () =>
	new TRPCError({
		code: "NOT_FOUND",
		message: "This link does not work any more",
	});
