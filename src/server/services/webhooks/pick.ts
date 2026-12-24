import { db } from "~/server/db";
import { unprotectedAmong } from "~/server/services/protection/unprotected";
import type { Prisma } from "~prisma";
import { type OpenedUrl, openUrls, UNREADABLE_HOST } from "./open-urls";
import { capHostOf } from "./pool";
import { PER_USER_BATCH } from "./schedule";

/** How many due deliveries one pull returns at most. */
const ATTEMPT_BATCH = 200;

/**
 * The webhook's own name and url stay unread here: the name is not needed
 * to send, and the url is opened on its own so that one cell that cannot be
 * opened does not hide every other delivery of the batch.
 */
type DueRow = Prisma.WebhookDeliveryGetPayload<{
	include: { webhook: { omit: { name: true; url: true } }; event: true };
}>;

export type DueDelivery = DueRow & OpenedUrl;

/**
 * The due deliveries to work on now: at most PER_USER_BATCH per account,
 * oldest first, interleaved across accounts (everyone's oldest, then
 * everyone's second oldest). Plain "oldest first" would let one account with
 * a backlog fill the batch for as long as the backlog lasts.
 */
export async function pickDue(now: Date): Promise<DueDelivery[]> {
	const picked = await db.$queryRaw<{ id: string }[]>`
		SELECT "id" FROM (
			SELECT "id", "nextAttemptAt",
				row_number() OVER (PARTITION BY "userId" ORDER BY "nextAttemptAt", "id") AS "rank"
			FROM "webhook_delivery"
			WHERE "status" = 'PENDING' AND "nextAttemptAt" <= ${now}
		) due
		WHERE "rank" <= ${PER_USER_BATCH}
		ORDER BY "rank", "nextAttemptAt", "id"
		LIMIT ${ATTEMPT_BATCH}`;
	if (picked.length === 0) return [];
	const rows = await db.webhookDelivery.findMany({
		where: { id: { in: picked.map((p) => p.id) } },
		include: { webhook: { omit: { name: true, url: true } }, event: true },
	});
	const byId = new Map(rows.map((r) => [r.id, r]));
	// A protected account's url stays sealed: attempt() cancels its deliveries.
	const open = await unprotectedAmong(
		db,
		rows.map((r) => r.userId),
	);
	const urls = await openUrls([
		...new Set(rows.filter((r) => open.has(r.userId)).map((r) => r.webhookId)),
	]);
	return picked.flatMap((p): DueDelivery[] => {
		const row = byId.get(p.id);
		if (!row) return [];
		// A webhook deleted since the read takes its deliveries with it.
		if (open.has(row.userId) && !urls.has(row.webhookId)) return [];
		const url = urls.get(row.webhookId) ?? null;
		return [
			url === null
				? { ...row, url, host: UNREADABLE_HOST, urlError: true }
				: { ...row, url, host: capHostOf(url) },
		];
	});
}
