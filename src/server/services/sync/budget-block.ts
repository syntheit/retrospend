/**
 * The budget block of GET /sync/shares: what a device needs to
 * read the budget figures the way the server does, from the caller's own
 * rows plus this block. It rides on the shares snapshot so the owed totals
 * and the splits come from one database snapshot.
 *
 * Two transactions per pull, because a read-only snapshot cannot freeze the
 * values it valued (a foreign row is valued at the rate of the day it is first
 * read and then kept, valuer.ts):
 *
 * - tx1 (freezeForDevice, default isolation) is the same read the budget
 *   figures make (budgetReads: the month view and the plan cost, whose closed
 *   months' income rows are valued too), so it freezes and marks stale exactly
 *   what a page or a registry read would. A device pull counts as that first
 *   read.
 * - tx2 (readBudgetBlock, inside the repeatable-read read-only snapshot of the
 *   shares) runs the very same reads, without writing, and counts every value
 *   they would freeze (load-state.ts readingForDevice). When any remain, a row
 *   came in or a rate day turned between the two, or tx1 was skipped on a quiet
 *   log and something with no stamp changed (a new share, a settlement, a rate
 *   arriving): the caller runs tx1 once more and retries, and a second miss
 *   answers the budget as unavailable (the device must never value a row the
 *   server has not kept). What the retry covers is exactly the values those
 *   reads make; the block holds the frozen values of the caller's own expenses.
 *
 * The gap that remains while frozen values stay on the server: a device
 * that values a row itself before its next pull, across a rate rewrite (the
 * daily sync moves a rate row in place, 09:05 UTC) or on stale cached rates,
 * can read a value the server has not frozen yet. The pull's own check cannot
 * see rows the device alone holds; parity names those newer than `asOf`.
 *
 * Nothing here reads a title, a note or another person's identity: counterparties
 * and everyone else's ids are opaque keys (domain split-block.ts), and the
 * frozen values are only those of the caller's own expenses.
 */
import { bookValuationKey } from "@retrospend/domain/envelope/book-valuation-key";
import {
	type SplitBlock,
	splitBlockOf,
} from "@retrospend/domain/envelope/split-block";
import type { FreshValue } from "@retrospend/domain/envelope/valuer";
import type { db as globalDb } from "~/server/db";
import { userTransaction } from "~/server/db-tx";
import { readingForDevice } from "~/server/services/envelope/load-state";
import {
	forgetMonthViews,
	monthViewIn,
} from "~/server/services/envelope/month-read";
import { planCostIn } from "~/server/services/envelope/plan-read";
import { Prisma } from "~prisma";
import { soloBook } from "./book-entities";
import { readCutCursor } from "./changes";

type Tx = Prisma.TransactionClient;

export interface BudgetBlock {
	bookId: string;
	/** What the book's valuations depend on (domain bookValuationKey): a device reads the figures only while it matches its own. */
	valuationKey: string;
	/** The sync cursor this block is exact at: usable once every cursor the device holds has reached it. */
	asOf: string;
	/** Values of the caller's own expenses frozen on the server, by their key. */
	frozen: Array<{ key: string; minor: number; approximate: boolean }>;
	splits: SplitBlock;
}

/** No book to read (Just track, a book others share, none with a default envelope), a block, or one that failed. */
export type BudgetRead =
	| { kind: "none" }
	| { kind: "unavailable" }
	| { kind: "block"; block: BudgetBlock; unfrozen: number };

/**
 * What the budget figures read, at the default needFrom like a registry read:
 * the month view (its own rows and the shares) and the plan cost, which reads
 * the closed months' income rows behind a checkpoint and another month view.
 * tx1 and tx2 both run exactly this, so what one freezes the other counts.
 * (The spending before the book starts is the year view's, not a figure's.)
 */
async function budgetReads(tx: Tx, userId: string, now: Date) {
	forgetMonthViews(tx);
	const view = await monthViewIn(tx, userId, now);
	if (!view) return null;
	await planCostIn(tx, userId, {}, now);
	// The plan cost's own read of this month (needFrom set to it, memoized by the
	// plan cost above): it may start from a later checkpoint than the default one.
	const plan = await monthViewIn(
		tx,
		userId,
		now,
		view.loaded.input.currentMonth,
	);
	return { view, plan: plan ?? view };
}

/**
 * tx1: reads the budget the way the figures do, so what a read freezes or
 * marks stale is done before the snapshot. False when there is no personal
 * book of the caller's alone to read.
 */
export async function freezeForDevice(
	tx: Tx,
	userId: string,
	now: Date,
): Promise<boolean> {
	const book = await tx.budgetBook.findFirst({
		where: soloBook(userId),
		select: { defaultEnvelopeId: true },
	});
	if (!book?.defaultEnvelopeId) return false;
	return (await readingForDevice(() => budgetReads(tx, userId, now))) !== null;
}

/**
 * The entities whose stamps say a row a valuation reads may have changed.
 * Shares, settlements and rates have no stamp: when one of them leaves a value
 * unfrozen, tx2 counts it and the retry freezes it, so skipping tx1 on a log
 * with no new stamp is safe.
 */
const SIGNAL_ENTITIES = [
	"expense",
	"budget_book",
	"book_period",
	"asset_account",
	"recurring_template",
];

/**
 * A fingerprint of the caller's stamps of those entities: how many, and a sum
 * of a hash of each stamp's (txid, seq). Any stamp that is new or rewritten
 * changes it, whatever its txid is relative to the others. It is not cut at
 * the oldest open transaction on the server (the sync cursors need that cut to
 * stay ordered; a change fingerprint does not), so an open transaction elsewhere
 * cannot hide a new stamp and make tx1 skip. A stamp is read once its writer
 * committed, which is when its row can be valued.
 */
async function stampSignal(tx: Tx, userId: string): Promise<string> {
	const rows = await tx.$queryRaw<{ n: string; h: string }[]>(Prisma.sql`
		SELECT count(c."seq")::text AS "n",
		       COALESCE(sum(hashtextextended(c."txid"::text || ':' || c."seq"::text, 0)), 0)::text AS "h"
		FROM unnest(${SIGNAL_ENTITIES}::text[]) WITH ORDINALITY AS e(entity, ord)
		LEFT JOIN "sync_change" c ON c."userId" = ${userId} AND c."entity" = e.entity
		GROUP BY e.entity, e.ord
		ORDER BY e.ord`);
	return rows.map((r) => `${r.n}:${r.h}`).join(",");
}

/** What tx1 last saw per user in this process; a restart only costs one more run. */
const lastRun = new Map<string, string>();
const LAST_RUN_LIMIT = 10_000;

function remember(userId: string, signal: string) {
	lastRun.delete(userId);
	lastRun.set(userId, signal);
	if (lastRun.size > LAST_RUN_LIMIT) {
		const oldest = lastRun.keys().next().value;
		if (oldest !== undefined) lastRun.delete(oldest);
	}
}

/**
 * Runs tx1 for the caller. Unless `force`, it is skipped when no stamp of the
 * entities above arrived since the last run for this user in this process.
 * An error is logged without its text and swallowed: tx2 then finds what is
 * still unfrozen and the retry rule decides, so a failed freeze can never
 * leave a device with a value the server does not hold.
 */
export async function runFreeze(
	db: typeof globalDb,
	userId: string,
	opts: { force?: boolean; timeoutMs?: number } = {},
): Promise<"ran" | "skipped" | "failed"> {
	try {
		const done = await userTransaction(
			db,
			userId,
			async (tx) => {
				const signal = await stampSignal(tx, userId);
				if (!opts.force && lastRun.get(userId) === signal) return null;
				const ran = await freezeForDevice(tx, userId, new Date());
				return ran ? signal : null;
			},
			// A full book read: longer than the default five seconds at 10k rows.
			{ timeout: opts.timeoutMs ?? 30_000 },
		);
		if (done === null) return "skipped";
		remember(userId, done);
		return "ran";
	} catch (error) {
		console.error(
			"Freezing for a device failed",
			error instanceof Error ? error.name : "unknown",
		);
		return "failed";
	}
}

/** The frozen values whose key starts with one of the caller's own expense ids. */
export async function ownFrozen(tx: Tx, bookId: string, userId: string) {
	const rows = await tx.$queryRaw<
		{ key: string; minor: bigint; approximate: boolean }[]
	>(Prisma.sql`
		SELECT v."key", v."minor", v."approximate"
		FROM "budget_row_value" v
		WHERE v."bookId" = ${bookId}
		  AND split_part(v."key", '|', 1) IN (
			SELECT x."id" FROM "expense" x WHERE x."userId" = ${userId}
		  )
		ORDER BY v."key"`);
	return rows.map((r) => ({
		key: r.key,
		minor: Number(r.minor),
		approximate: r.approximate,
	}));
}

/** Which of these ids are the caller's own expenses. */
async function ownExpenseIds(
	tx: Tx,
	userId: string,
	ids: string[],
): Promise<Set<string>> {
	if (ids.length === 0) return new Set();
	const rows = await tx.expense.findMany({
		where: { userId, id: { in: ids } },
		select: { id: true },
	});
	return new Set(rows.map((r) => r.id));
}

/**
 * tx2: the block for the caller, in the transaction of the snapshot. Writes
 * nothing; `unfrozen` counts the values the load had to make itself.
 */
export async function readBudgetBlock(
	tx: Tx,
	userId: string,
	now: Date,
): Promise<BudgetRead> {
	const shared = await tx.budgetBook.findFirst({
		where: {
			createdById: userId,
			isPersonal: true,
			members: { some: { userId: { not: userId } } },
		},
		select: { id: true },
	});
	if (shared) return { kind: "none" };
	// The reads tx1 makes, counting instead of freezing (and reading no names).
	const fresh = new Map<string, FreshValue>();
	const reads = await readingForDevice(
		() => budgetReads(tx, userId, now),
		fresh,
	);
	if (!reads) return { kind: "none" };
	const { loaded } = reads.view;
	const asOf = await readCutCursor(tx);
	const checkpoint = loaded.checkpoint;
	const planCheckpoint = reads.plan.loaded.checkpoint;
	const behind = [checkpoint, planCheckpoint].flatMap((c) => [
		...(c?.missingRates ?? []).flatMap((r) => (r.rowId ? [r.rowId] : [])),
		...(c?.approximate ?? []).map((r) => r.rowId),
	]);
	const block: BudgetBlock = {
		bookId: loaded.row.id,
		valuationKey: bookValuationKey(loaded.row),
		asOf,
		frozen: await ownFrozen(tx, loaded.row.id, userId),
		splits: splitBlockOf(loaded.splits, loaded.shareSide, {
			missingRates: checkpoint?.missingRates ?? [],
			approximate: checkpoint?.approximate ?? [],
			own: await ownExpenseIds(tx, userId, behind),
			plan: {
				missingRates: planCheckpoint?.missingRates ?? [],
				approximate: planCheckpoint?.approximate ?? [],
			},
		}),
	};
	return { kind: "block", block, unfrozen: fresh.size };
}
