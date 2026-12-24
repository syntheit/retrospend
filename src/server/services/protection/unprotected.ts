import { isProtected } from "@retrospend/api-contract/protection-state";
import type { Prisma } from "~prisma";

/**
 * The ids among `userIds` (left out: every account) whose account is
 * unprotected (an explicit OFF), for
 * a batch worker that decides per event owner, or an owner script. Pass the
 * owner client or the owner transaction the caller already holds: the state is
 * not readable from the user-scoped client. An id with no user row is left
 * out, so a missing user is protected, and a failed read throws, so the batch
 * goes no further.
 *
 * It lives apart from now.ts because the owner scripts run with only
 * DATABASE_URL set, and now.ts loads the app's client, which needs the rest.
 */
export async function unprotectedAmong(
	tx: { user: Pick<Prisma.TransactionClient["user"], "findMany"> },
	userIds?: readonly string[],
): Promise<Set<string>> {
	const rows = await tx.user.findMany({
		where: userIds && { id: { in: [...new Set(userIds)] } },
		select: { id: true, protectionState: true },
	});
	return new Set(
		rows.filter((r) => !isProtected(r.protectionState)).map((r) => r.id),
	);
}
