/**
 * What the two commits that switch protection share: the transaction they run
 * in, the locks they take first and the vault they were sealed against.
 */
import type { VaultHead } from "@retrospend/api-contract";
import { fromBase64Url, NONCE_AT, NONCE_BYTES } from "@retrospend/crypto";
import { db } from "~/server/db";
import { isSerializationFailure } from "~/server/db-contention";
import { LONGEST_TRANSACTION_MS } from "~/server/db-pool-config";
import { userTransaction, withOwnerRole } from "~/server/db-tx";
import { Prisma } from "~prisma";
import { countProvedRun } from "../account-security.service";
import { primitives } from "../protection-keys/recovery-digest";
import {
	proveSignInSecret,
	requireSameSecret,
} from "../protection-keys/release";
import { ProtectionSwitchError } from "./errors";
import { RowHeldError, WAIT_FOR_ROWS_MS, waitForRow } from "./held-rows";

type Tx = Prisma.TransactionClient;

/**
 * Tens of thousands of rows are read, digested and written in one transaction,
 * so it gets the most there is: 100,000 expenses took about 11 s.
 */
export const COMMIT_TIMEOUT_MS = LONGEST_TRANSACTION_MS;
const TRIES = 3;

/** A first look, with no lock, so nothing is prepared for an account that is there already. `lockUser` decides. */
async function requireState(userId: string, from: "ON" | "OFF"): Promise<void> {
	const user = await db.user.findUnique({
		where: { id: userId },
		select: { protectionState: true },
	});
	if (user?.protectionState !== from)
		throw new ProtectionSwitchError("wrong_state");
}

/**
 * Runs a commit for a caller who proved the sign-in secret, the way keys/open
 * asks for it: a stolen session must not be able to delete the plain rows, or
 * the vault. The proof is checked before the transaction, because hashing is
 * slow, and the credential is locked first inside it.
 *
 * `prepare` holds everything that needs the proof and no lock (reading and
 * checking what was sent, digests of it, files, a search of a large log): while
 * `work` runs, other people's writes on a shared cost with this person wait.
 * It runs once, and `work` must check again, cheaply, that what it stands on
 * did not change.
 *
 * The transaction runs, whole, again when somebody else's holds a row it needs,
 * once that one is over (held-rows.ts), and when it lost a deadlock all the
 * same (the locks it takes before the user row's and for its own writes). READ
 * COMMITTED on purpose: each
 * statement after the user row's lock must see what the writers it waited for
 * committed, where a snapshot would show the rows as they were.
 */
export async function runCommit<T, P>(input: {
	userId: string;
	proof: { authKey: string; sessionId: string };
	/** The state the commit leaves. */
	from: "ON" | "OFF";
	prepare: () => Promise<P>;
	work: (tx: Tx, prepared: P) => Promise<T>;
	/** Runs all that comes after the proof when it is this commit's turn. */
	inTurn?: (run: () => Promise<T>) => Promise<T>;
}): Promise<T> {
	const { userId, proof, from, prepare, work, inTurn = (run) => run() } = input;
	const checked = await proveSignInSecret(userId, proof);
	await countProvedRun("protection-switch", userId);
	await requireState(userId, from);
	return inTurn(async () => {
		const prepared = await prepare();
		// Loaded before the transaction: nothing slow runs under the locks for the first time.
		await primitives();
		const until = performance.now() + WAIT_FOR_ROWS_MS;
		for (let deadlocks = 0; ; ) {
			try {
				return await userTransaction(
					db,
					userId,
					async (tx) => {
						await withOwnerRole(tx, () =>
							requireSameSecret(tx, userId, checked),
						);
						return work(tx, prepared);
					},
					{
						timeout: COMMIT_TIMEOUT_MS,
						isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
					},
				);
			} catch (error) {
				if (error instanceof RowHeldError)
					await waitForRow(
						error.row,
						Math.max(1, Math.round(until - performance.now())),
					);
				else if (!isSerializationFailure(error) || ++deadlocks >= TRIES)
					throw error;
			}
		}
	});
}

/**
 * The first lock, on the owner connection. The guard trigger on
 * every personal table reads this row FOR SHARE (20261224100000), so this waits
 * for each writer that already passed it, and every later one waits for the
 * commit. Staging a row holds it as a writer does (`SHARE`). Refuses unless the
 * account is in state `from`.
 *
 * NO KEY UPDATE and not UPDATE: it stops a share lock all the same, but not the
 * key share a foreign key takes, so an event or a notice someone else's write
 * stores for this account does not wait. The rest of such a write does: adding
 * or changing a shared cost this person is on marks their budget, which reads
 * this row FOR SHARE, and an edit also needs the shared row (`lockRecords`).
 * Both wait until the commit ends, and the commit waits for nobody's row while
 * it holds this one (held-rows.ts), so nothing belongs under this lock that
 * `prepare` could do. switch-10k.perf.pg.test.ts measures the wait.
 */
export async function lockUser(
	tx: Tx,
	userId: string,
	from: "ON" | "OFF",
	strength: "NO KEY UPDATE" | "SHARE" = "NO KEY UPDATE",
): Promise<void> {
	const [user] = await tx.$queryRaw<{ state: string }[]>`
		SELECT "protectionState"::text AS "state" FROM "user"
		WHERE "id" = ${userId} FOR ${Prisma.raw(strength)}`;
	if (user?.state !== from) throw new ProtectionSwitchError("wrong_state");
}

/** The second lock: the key set, which every vault write reads FOR SHARE, so the vault stands still. */
export async function lockKeySet(tx: Tx, userId: string): Promise<void> {
	await tx.$executeRaw`
		SELECT 1 FROM "protection_key_set" WHERE "userId" = ${userId} FOR UPDATE`;
}

/**
 * Locks the vault, and refuses unless its head record is live at the version the
 * phone names and sealed with the nonce it names. Every upload moves the head, so
 * another version means that another phone wrote since. The version alone is not
 * enough: a vault that was emptied or restored counts from an old number again,
 * and only the nonce says that it is the vault the phone looked at.
 */
export async function lockVault(
	tx: Tx,
	userId: string,
	head: VaultHead,
): Promise<void> {
	const seal = fromBase64Url(head.seal);
	if (seal?.length !== NONCE_BYTES) throw new ProtectionSwitchError("stale");
	await lockKeySet(tx, userId);
	const found = await tx.$queryRaw<{ one: number }[]>`
		SELECT 1 AS "one" FROM "vault_record"
		WHERE "userId" = ${userId} AND "id" = ${head.id}
		  AND "version" = ${head.version} AND "deletedAt" IS NULL
		  AND substring("ciphertext" FROM ${NONCE_AT + 1}::int FOR ${NONCE_BYTES}::int) = ${Buffer.from(seal)}::bytea`;
	if (found.length === 0) throw new ProtectionSwitchError("stale");
}
