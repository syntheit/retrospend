/**
 * The query planner's statistics after a turn-on. ANALYZE keeps samples of
 * real values where plain SQL reads them, and deleting the rows does not take
 * them away. In the tables a turn-on empties, only dates, flags, ids, currency
 * codes and the like have statistics (20261227300000_no_personal_statistics):
 * they are sampled again here, from the rows that are left. Of a table that is
 * empty now Postgres keeps the last ones. The amounts of shared rows are
 * sampled as ever, and those rows stay on the server too.
 *
 * It runs after the commit and never fails it: the commit leaves a row in
 * `pending_statistics`, which goes only when every table was analyzed, so a
 * crash, a lock or an error is made good by the hourly sweep
 * (retention-sweep.ts). ANALYZE reads a sample of at most 30,000 rows a table,
 * whatever the size, and blocks no reader and no writer. Owner connection only:
 * analyzing takes the table's owner.
 */
import {
	SEALED_COLUMNS,
	SEALED_TABLES,
} from "@retrospend/api-contract/protection-inventory";
import {
	DROPPED_TABLES,
	KEPT_TABLES,
} from "@retrospend/api-contract/protection-inventory-plain";
import { db } from "~/server/db";
import { errorCode } from "~/server/error-code";
import { Prisma } from "~prisma";

/** Every table a turn-on deletes from or empties a column of. */
export const REFRESHED_TABLES: readonly string[] = [
	...new Set(
		[
			...Object.values(SEALED_TABLES),
			...Object.values(SEALED_COLUMNS),
			...Object.values(DROPPED_TABLES),
			KEPT_TABLES.AuditLogEntry,
			KEPT_TABLES.Notification,
		].flatMap((t) => (t ? [t.table] : [])),
	),
].sort();

/** How long one table waits for a VACUUM or another ANALYZE of it before the sweep has to try again. */
const LOCK_TIMEOUT_MS = 5_000;

/** Notes that the statistics are to be made again, in the commit that deletes the rows. */
export async function askForStatistics(
	tx: Pick<Prisma.TransactionClient, "pendingStatistics">,
): Promise<void> {
	await tx.pendingStatistics.create({ data: {}, select: { id: true } });
}

/**
 * One statement, so Postgres ends it without this process. In a transaction of
 * several it stayed open for as long as the process was busy (108 s in a test
 * run), and an open one holds back the vault feed and the events of everybody.
 * A DO block takes no parameters; both parts come from this file.
 */
async function analyze(table: string, lockTimeoutMs: number): Promise<void> {
	await db.$executeRaw(
		Prisma.raw(`DO $$ BEGIN
			PERFORM set_config('lock_timeout', '${Math.trunc(lockTimeoutMs)}', true);
			ANALYZE "${table}";
		END $$`),
	);
}

async function refresh(lockTimeoutMs: number): Promise<number> {
	// Read first: a turn-on that commits from here on keeps its row.
	const asked = await db.pendingStatistics.findMany({ select: { id: true } });
	if (asked.length === 0) return 0;
	let failed = 0;
	for (const table of REFRESHED_TABLES) {
		try {
			await analyze(table, lockTimeoutMs);
		} catch (error) {
			failed += 1;
			console.error(
				`[protection] ${table} was not analyzed; the sweep tries again: ${errorCode(error)}`,
			);
		}
	}
	if (failed > 0) return 0;
	const { count } = await db.pendingStatistics.deleteMany({
		where: { id: { in: asked.map((row) => row.id) } },
	});
	return count;
}

let last: Promise<unknown> = Promise.resolve();

/** Makes the statistics again if a turn-on asked for it, and returns how many did. One run at a time; never throws. */
export function refreshStatistics(
	lockTimeoutMs = LOCK_TIMEOUT_MS,
): Promise<number> {
	const run = last.then(() =>
		refresh(lockTimeoutMs).catch((error) => {
			console.error(
				"[protection] statistics were not refreshed; the sweep tries again:",
				errorCode(error),
			);
			return 0;
		}),
	);
	last = run;
	return run;
}
