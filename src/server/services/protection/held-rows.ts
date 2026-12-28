/**
 * The one rule about locks beside a switch: once it holds the user row, it
 * waits for no other row. Everybody else locks in an order of their own (a
 * write on a shared cost takes the cost, its shares or a category, and asks
 * for the user row when it marks a budget), so a switch that waited for one of
 * those would make a circle, and Postgres would end one of the two, often the
 * other person's write. Here the switch takes only what is free. When a row is
 * held it lets go of everything, waits for that one row while it holds nothing,
 * and starts again (`runCommit`). So no writer has to know an order, today's
 * or one written later.
 */
import { db } from "~/server/db";
import { sqlstateOf } from "~/server/db-contention";
import { TransactionTimeoutError } from "~/server/db-tx";
import { Prisma } from "~prisma";

type Tx = Prisma.TransactionClient;

/** `UPDATE` for a row about to go; `NO KEY UPDATE` for one that stays, which other rows may go on pointing at. */
export type Strength = "UPDATE" | "NO KEY UPDATE";

interface HeldRow {
	readonly table: Prisma.Sql;
	/** Where the row is in its table. */
	readonly at: string;
	readonly strength: Strength;
}

/** Somebody else's transaction holds a row the switch needs. `runCommit` handles it; it reaches no caller. */
export class RowHeldError extends Error {
	override readonly name = "RowHeldError";
	constructor(readonly row: HeldRow) {
		super("Another transaction holds a row of this switch");
	}
}

/** Locks the rows of `table` that `which` names, on the owner connection, and returns how many. Throws `RowHeldError` instead of waiting. */
export async function takeRows(
	tx: Pick<Tx, "$queryRaw">,
	table: Prisma.Sql,
	which: Prisma.Sql,
	strength: Strength,
): Promise<number> {
	const [row] = await tx.$queryRaw<{ taken: number; held: string | null }[]>`
		WITH "taken" AS MATERIALIZED (
			SELECT ctid AS "at" FROM ${table} WHERE ${which}
			FOR ${Prisma.raw(strength)} SKIP LOCKED
		)
		SELECT (SELECT count(*)::int FROM "taken") AS "taken",
		       (SELECT ctid::text FROM ${table} WHERE ${which}
		          AND ctid NOT IN (SELECT "at" FROM "taken") LIMIT 1) AS "held"`;
	if (row?.held) throw new RowHeldError({ table, at: row.held, strength });
	return row?.taken ?? 0;
}

/**
 * Waits until nobody holds the row, in a transaction of its own that has no
 * other lock. A row that was changed or deleted meanwhile is not found, which
 * is as good. After `ms` the switch is `busy`.
 */
export async function waitForRow(
	{ table, at, strength }: HeldRow,
	ms: number,
): Promise<void> {
	try {
		await db.$transaction(
			async (tx) => {
				await tx.$executeRaw`SELECT set_config('lock_timeout', ${`${ms}ms`}, true)`;
				await tx.$queryRaw`
					SELECT 1 AS "one" FROM ${table} WHERE ctid = ${at}::tid
					FOR ${Prisma.raw(strength)}`;
			},
			{ timeout: ROW_WAIT_TIMEOUT_MS },
		);
	} catch (error) {
		if (sqlstateOf(error) !== "55P03") throw error;
		throw new TransactionTimeoutError({ cause: error });
	}
}

/** How long a switch waits for other people's writes in all: longer than one of them may take. */
export const WAIT_FOR_ROWS_MS = 30_000;
/** The transaction that waits outlives its wait, so that the wait is what ends. */
export const ROW_WAIT_TIMEOUT_MS = WAIT_FOR_ROWS_MS + 5_000;
