/**
 * Money previews (R30, IMPLEMENTATION §2.4): every money action shows, before
 * saving, exactly what it will change and what it will not. The preview is a
 * dry run of the real mutation inside a transaction that always rolls back,
 * so preview = result by construction.
 *
 * How a mutation registers:
 *
 * 1. Write it as a `MoneyMutation` in a `*.mutation.ts` file under
 *    `src/server/services` (for example `services/payments/record.mutation.ts`):
 *
 *      export const recordPayment: MoneyMutation<RecordPaymentInput, Payment> = {
 *        id: "payment.record",
 *        touches: ["owed.owedToYou", "owed.youOwe", "balance.withPerson"],
 *        scope: (input) => ({ personId: input.personId }),
 *        run: async (tx, input, actor) => {
 *          const payment = await writePayment(tx, input, actor.userId);
 *          return { value: payment, undo: { kind: "revert", mutation: "payment.record", rows: [{ table: "payment", id: payment.id }] } };
 *        },
 *      };
 *
 *    `run` does every read and write through `tx`. The global `db`, or any
 *    service built on it (audit `logEvent`, a service that opens its own
 *    `$transaction`), uses another connection that commits even during a
 *    preview. Biome bans importing `~/server/db` in `*.mutation.ts` files and
 *    in `src/server/services/figures/**` (biome.jsonc overrides); helpers they
 *    call must take `tx` too. Side effects outside the database (emails,
 *    push) go after `apply` resolves, since a preview cannot undo them.
 * 2. Every id in `touches` must be registered in `src/server/figures/registry.ts`;
 *    an unknown id fails before any transaction opens. Figures marked
 *    `inEveryPreview` (accounts, net worth) are checked on top, which is what
 *    lets a sheet say "Your accounts and net worth: no change".
 * 3. Expose the pair from the transport, both calling the same object:
 *      forUser(ctx.userId).preview(recordPayment, input)   // `.../preview`
 *      forUser(ctx.userId).apply(recordPayment, input)     // the write
 *    Both return `{ value, changes[], unchanged[], unavailable[] }`; apply adds
 *    the `undo` token. Changes are per currency and never converted.
 *
 * A preview runs at REPEATABLE READ so its before and after snapshots see one
 * consistent view of other users' writes; apply runs at READ COMMITTED like
 * every other write. A preview that hits a serialization failure runs once more
 * from a fresh transaction, then throws `PreviewBusyError` (busy.ts).
 */
import { db } from "~/server/db";
import {
	type UserTransactionOptions,
	userTransaction,
	WRITE_TIMEOUT_MS,
} from "~/server/db-tx";
import {
	createFiguresRegistry,
	type FigureDb,
	type FiguresRegistry,
	figures,
} from "~/server/figures/registry";
import { notifyEventsCommitted } from "~/server/services/events/notify";
import { recordMutationEvent } from "~/server/services/events/scope";
import { isProtectedNow } from "~/server/services/protection/now";
import { Prisma } from "~prisma";
import { runTransaction } from "./busy";
import { createPreviewRunner, type PreviewRunner } from "./runner";
import type { TransactionPurpose, TransactionRunner } from "./types";

/**
 * A preview reads every figure twice, so it gets more than Prisma's 5s default.
 * Apply does the same reads and the writes, so it gets the same budget: a write
 * whose preview fit must not then fail on a slower apply (a 100-row bulk delete
 * of spread expenses on a sealed, loaded server passed 5s).
 */
export const PREVIEW_TIMEOUT_MS = WRITE_TIMEOUT_MS;

const TRANSACTION_OPTIONS: Record<TransactionPurpose, UserTransactionOptions> =
	{
		preview: {
			isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
			timeout: PREVIEW_TIMEOUT_MS,
		},
		apply: {
			isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
			timeout: PREVIEW_TIMEOUT_MS,
		},
	};

/** The RLS transaction a preview or apply runs in for `userId`. Exported so pg tests use the real one. */
export function userTransactionRunner(
	userId: string,
): TransactionRunner<FigureDb> {
	return (work, purpose) =>
		runTransaction(purpose, () =>
			userTransaction(db, userId, work, TRANSACTION_OPTIONS[purpose]),
		);
}

/** A runner that measures the figures of `registry`. */
function runnerFor(
	userId: string,
	registry: FiguresRegistry,
): PreviewRunner<FigureDb> {
	return createPreviewRunner({
		figures: registry,
		actor: { userId },
		transaction: userTransactionRunner(userId),
		// Every applied mutation appends its event in its own transaction (the outbox).
		onApplied: recordMutationEvent,
		afterCommit: notifyEventsCommitted,
	});
}

const readsShared = (id: string) => figures.get(id).shared === true;

/** The same runner with only the figures that read shared rows (`shared` in their definition). */
function sharedRunnerFor(userId: string): PreviewRunner<FigureDb> {
	const runner = runnerFor(
		userId,
		createFiguresRegistry(
			figures.ids.filter(readsShared).map((id) => figures.get(id)),
		),
	);
	const narrow = <M extends { readonly touches: readonly string[] }>(m: M) => ({
		...m,
		touches: m.touches.filter(readsShared),
	});
	return {
		preview: (mutation, input) => runner.preview(narrow(mutation), input),
		apply: (mutation, input) => runner.apply(narrow(mutation), input),
	};
}

/**
 * The runner of one person's writes. A protected account's personal rows are
 * not on the server, so a figure that sums them would be wrong: its previews
 * and results carry the shared figures only, and its phone computes the rest.
 */
export function forUser(userId: string): PreviewRunner<FigureDb> {
	const pick = async () =>
		(await isProtectedNow(userId))
			? sharedRunnerFor(userId)
			: runnerFor(userId, figures);
	return {
		preview: async (mutation, input) => (await pick()).preview(mutation, input),
		apply: async (mutation, input) => (await pick()).apply(mutation, input),
	};
}

export { PreviewBusyError } from "./busy";
export type { PreviewRunner } from "./runner";
export type * from "./types";
