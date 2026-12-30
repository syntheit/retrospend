import { AsyncLocalStorage } from "node:async_hooks";
import { lockCredential } from "~/server/services/protection-keys/password-writes";
import { adminDb } from "~/test/pg-harness";
import type { Prisma } from "~prisma";

/**
 * How many transactions wait for this one, or for one that does. Other tests of
 * the same database have waiters of their own, which say nothing of a request
 * that was started here.
 */
async function waitersOf(tx: Prisma.TransactionClient) {
	const [own] = await tx.$queryRaw<{ pid: number }[]>`
		SELECT pg_backend_pid() AS pid`;
	return async (): Promise<number> => {
		const [row] = await adminDb.$queryRaw<{ n: number }[]>`
			WITH RECURSIVE blocked AS (
				SELECT pid, pg_blocking_pids(pid) AS by FROM pg_stat_activity
				WHERE datname = current_database() AND wait_event_type = 'Lock'
			), waiting AS (
				SELECT pid FROM blocked WHERE ${own?.pid}::int = ANY(by)
				UNION
				SELECT b.pid FROM blocked b JOIN waiting w ON w.pid = ANY(b.by)
			)
			SELECT count(*)::int AS n FROM waiting`;
		return row?.n ?? 0;
	};
}

/**
 * Runs `run` while another transaction holds a lock, so that `run` has read
 * what it needs and is waiting at the lock; `work` writes in the holder, which
 * then commits, and `run` goes on to see the result. `lock` takes the lock in
 * the holder.
 */
export async function holdLock<T>(
	lock: (tx: Prisma.TransactionClient) => Promise<unknown>,
	work: (tx: Prisma.TransactionClient) => Promise<void>,
	run: () => Promise<T>,
): Promise<T> {
	let locked!: () => void;
	const ready = new Promise<void>((resolve) => {
		locked = resolve;
	});
	const holder = adminDb.$transaction(
		async (tx) => {
			await lock(tx);
			const waiters = await waitersOf(tx);
			locked();
			// Wait until the run's transaction is queued behind this lock.
			for (let i = 0; i < 600; i++) {
				if ((await waiters()) > 0) break;
				await new Promise((r) => setTimeout(r, 50));
			}
			await work(tx);
		},
		{ timeout: 60_000, maxWait: 60_000 },
	);
	await ready;
	const [result] = await Promise.all([run(), holder]);
	return result;
}

/** `holdLock` on the account's credential row. */
export const holdCredentialLock = <T>(
	userId: string,
	work: (tx: Prisma.TransactionClient) => Promise<void>,
	run: () => Promise<T>,
) => holdLock((tx) => lockCredential(tx, userId), work, run);

/** Locks the user's key set row, as a writer of the set does. */
export const lockSetOf = (userId: string) => (tx: Prisma.TransactionClient) =>
	tx.$queryRaw`SELECT "userId" FROM "protection_key_set" WHERE "userId" = ${userId} FOR UPDATE`;

/** `holdLock` on the user's key set row, as a writer of the set holds it. */
export const holdSetLock = <T>(
	userId: string,
	work: (tx: Prisma.TransactionClient) => Promise<void>,
	run: () => Promise<T>,
) => holdLock(lockSetOf(userId), work, run);

/**
 * `holdLock`, with a second request that comes while `first` waits and has to
 * wait too: answers both, once the lock was let go. The second starts as a
 * request of its own and not inside the holder's transaction, where nothing may
 * load a key. When it ends without having waited this fails at once and lets the
 * lock go: an open transaction holds back every feed of the server.
 */
export async function holdLockForTwo<A, B>(
	lock: (tx: Prisma.TransactionClient) => Promise<unknown>,
	first: () => Promise<A>,
	second: () => Promise<B>,
): Promise<[A, B]> {
	const asRequest = AsyncLocalStorage.snapshot();
	let late: Promise<B> | undefined;
	const answer = await holdLock(
		lock,
		async (tx) => {
			const waiters = await waitersOf(tx);
			let isOver = false;
			late = asRequest(second);
			const over = () => {
				isOver = true;
			};
			late.then(over, over);
			for (let i = 0; i < 600; i++) {
				if ((await waiters()) >= 2) return;
				if (isOver)
					throw new Error("The second request ended and never waited", {
						cause: await late,
					});
				await new Promise((r) => setTimeout(r, 50));
			}
			throw new Error("The second request never waited");
		},
		first,
	);
	return [answer, await (late as Promise<B>)];
}
