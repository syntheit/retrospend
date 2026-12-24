/**
 * What the two commits that switch protection share: the transaction they run
 * in, the locks they take first and the vault they were sealed against.
 */
import type { VaultHead } from "@retrospend/api-contract";
import { db } from "~/server/db";
import { isSerializationFailure } from "~/server/db-contention";
import { userTransaction } from "~/server/db-tx";
import { Prisma } from "~prisma";
import { primitives } from "../protection-keys/recovery-digest";
import { ProtectionSwitchError } from "./errors";

type Tx = Prisma.TransactionClient;

/** Tens of thousands of rows are read, digested and written in one transaction. */
export const COMMIT_TIMEOUT_MS = 120_000;
const TRIES = 3;

/**
 * Runs a commit, whole, again when it lost a deadlock: it locks many rows that
 * other writers hold in their own order. READ COMMITTED on purpose: each
 * statement after the user row's lock must see what the writers it waited for
 * committed, where a snapshot would show the rows as they were.
 */
export async function runCommit<T>(
	userId: string,
	work: (tx: Tx) => Promise<T>,
): Promise<T> {
	// Loaded before the transaction: nothing slow runs under the locks for the first time.
	await primitives();
	for (let attempt = 1; ; attempt++) {
		try {
			return await userTransaction(db, userId, work, {
				timeout: COMMIT_TIMEOUT_MS,
				isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
			});
		} catch (error) {
			if (attempt >= TRIES || !isSerializationFailure(error)) throw error;
		}
	}
}

/**
 * The first lock, on the owner connection. The guard trigger on
 * every personal table reads this row FOR SHARE (20261224100000), so this waits
 * for each writer that already passed it, and every later one waits for the
 * commit. Staging a row holds it as a writer does (`SHARE`). Refuses unless the
 * account is in state `from`.
 */
export async function lockUser(
	tx: Tx,
	userId: string,
	from: "ON" | "OFF",
	strength: "UPDATE" | "SHARE" = "UPDATE",
): Promise<void> {
	const [user] = await tx.$queryRaw<{ state: string }[]>`
		SELECT "protectionState"::text AS "state" FROM "user"
		WHERE "id" = ${userId} FOR ${Prisma.raw(strength)}`;
	if (user?.state !== from) throw new ProtectionSwitchError("wrong_state");
}

/**
 * Locks the key set, which every vault write reads FOR SHARE, so the vault
 * stands still, and refuses unless the vault's head record is live at the
 * version the phone names: every upload moves the head, so another version
 * means another phone wrote since.
 */
export async function lockVault(
	tx: Tx,
	userId: string,
	head: VaultHead,
): Promise<void> {
	const keys = await tx.$queryRaw<{ one: number }[]>`
		SELECT 1 AS "one" FROM "protection_key_set"
		WHERE "userId" = ${userId} FOR UPDATE`;
	if (keys.length === 0) throw new ProtectionSwitchError("keys_missing");
	const found = await tx.$queryRaw<{ one: number }[]>`
		SELECT 1 AS "one" FROM "vault_record"
		WHERE "userId" = ${userId} AND "id" = ${head.id}
		  AND "version" = ${head.version} AND "deletedAt" IS NULL`;
	if (found.length === 0) throw new ProtectionSwitchError("stale");
}
