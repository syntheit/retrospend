import { randomBytes } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { hashToken } from "~/server/lib/tokens";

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

/** The confirm page shows this text. */
export const deadConfirmLink = () =>
	new TRPCError({
		code: "NOT_FOUND",
		message:
			"This link does not work any more. In your profile, cancel the pending change and start it again.",
	});

/** The stop page shows this text. */
export const deadStopLink = () =>
	new TRPCError({
		code: "NOT_FOUND",
		message:
			"This link does not work any more: the change was already confirmed, canceled or replaced. If it was not you, write to the admin of this server.",
	});
