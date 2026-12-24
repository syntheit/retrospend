/**
 * The rows a phone sends back before protection is turned off. They wait here
 * as plain data (sealed at rest, like any user text) for the one commit that
 * writes them into their tables (turn-off.ts). They leave at that commit, at
 * an abort, or after a day.
 */
import { createHash } from "node:crypto";
import {
	AVATAR_MAX_BYTES,
	type StageProtectionRows,
} from "@retrospend/api-contract";
import { isRecordModel } from "@retrospend/api-contract/protection-inventory";
import {
	recordKey,
	toWireRow,
	type WireRecord,
	type WireRow,
	WireValueError,
} from "@retrospend/api-contract/protection-rows";
import { db, type db as globalDb } from "~/server/db";
import { userTransaction, withOwnerRole } from "~/server/db-tx";
import type { Prisma } from "~prisma";
import { lockUser } from "./commit";
import { ProtectionSwitchError } from "./errors";

export const STAGED_TTL_MS = 24 * 60 * 60 * 1000;
const READ_BATCH = 1000;

/** A row as its table can hold it, every column present, or `rows_invalid`. */
function checked(given: StageProtectionRows["rows"][number]): WireRecord {
	const { table, row } = given;
	if (!isRecordModel(table)) throw new ProtectionSwitchError("rows_invalid");
	// A picture's path is the server's: a client could name anyone's file.
	if (
		table === "AssetAccount" &&
		row.iconKind === "IMAGE" &&
		row.iconValue !== null
	)
		throw new ProtectionSwitchError("rows_invalid");
	try {
		const record = { table, row: toWireRow(table, row) };
		if (
			table === "AccountPicture" &&
			Buffer.byteLength(String(record.row.image), "base64") > AVATAR_MAX_BYTES
		)
			throw new ProtectionSwitchError("rows_invalid");
		return record;
	} catch (error) {
		if (error instanceof WireValueError)
			throw new ProtectionSwitchError("rows_invalid");
		throw error;
	}
}

const keyText = (record: WireRecord) => JSON.stringify(recordKey(record));

export async function stageRows(
	userDb: typeof globalDb,
	userId: string,
	rows: StageProtectionRows["rows"],
	now = new Date(),
): Promise<{ staged: number; expiresAt: Date }> {
	const records = new Map(
		rows.map((given) => {
			const record = checked(given);
			return [keyText(record), record] as const;
		}),
	);
	if (records.size !== rows.length)
		throw new ProtectionSwitchError("rows_invalid");
	const expiresAt = new Date(now.getTime() + STAGED_TTL_MS);
	return userTransaction(userDb, userId, async (tx) => {
		// Held to the end: a commit or another switch waits, and no row lands
		// here after one turned protection off.
		await withOwnerRole(tx, () => lockUser(tx, userId, "ON", "SHARE"));
		await tx.protectionRestoreRow.deleteMany({
			where: { userId, recordKey: { in: [...records.keys()] } },
		});
		await tx.protectionRestoreRow.createMany({
			data: [...records].map(([key, record]) => ({
				userId,
				recordKey: key,
				rowText: JSON.stringify(record),
				expiresAt,
			})),
		});
		const staged = await tx.protectionRestoreRow.count({
			where: { userId, expiresAt: { gt: now } },
		});
		return { staged, expiresAt };
	});
}

/** What was staged when it was read: how many rows and a digest of their ids. A row sent again gets a new id, and none is ever changed. */
export interface StagedMark {
	readonly count: number;
	readonly ids: string;
}

/** The caller's staged rows that have not expired, and their mark. */
export async function readStaged(
	tx: Prisma.TransactionClient,
	userId: string,
	now: Date,
): Promise<{ records: WireRecord[]; mark: StagedMark }> {
	const records: WireRecord[] = [];
	const ids: string[] = [];
	for (;;) {
		const after = ids.at(-1);
		const batch = await tx.protectionRestoreRow.findMany({
			where: {
				userId,
				expiresAt: { gt: now },
				...(after && { id: { gt: after } }),
			},
			orderBy: { id: "asc" },
			take: READ_BATCH,
			select: { id: true, userId: true, rowText: true },
		});
		for (const { id, rowText } of batch) {
			ids.push(id);
			records.push(JSON.parse(rowText) as { table: never; row: WireRow });
		}
		if (batch.length < READ_BATCH) break;
	}
	const text = ids.sort().join(",");
	return {
		records,
		mark: {
			count: ids.length,
			ids: createHash("sha256").update(text).digest("hex"),
		},
	};
}

/**
 * Refuses (`stale`) unless the caller's staged rows are the ones that were
 * read. Asked under the commit's lock, which staging waits for, instead of
 * reading them all again.
 */
export async function requireStaged(
	tx: Prisma.TransactionClient,
	userId: string,
	now: Date,
	mark: StagedMark,
): Promise<void> {
	const [held] = await tx.$queryRaw<StagedMark[]>`
		SELECT count(*)::int AS "count",
		       encode(sha256(convert_to(coalesce(string_agg("id", ',' ORDER BY "id" COLLATE "C"), ''), 'UTF8')), 'hex') AS "ids"
		FROM "protection_restore_row"
		WHERE "userId" = ${userId} AND "expiresAt" > ${now.toISOString()}::timestamp`;
	if (held?.count !== mark.count || held.ids !== mark.ids)
		throw new ProtectionSwitchError("stale");
}

/** An abort: protection stays on, and no plain copy is left. */
export async function dropStaged(
	userDb: Pick<typeof globalDb, "protectionRestoreRow">,
	userId: string,
): Promise<number> {
	const { count } = await userDb.protectionRestoreRow.deleteMany({
		where: { userId },
	});
	return count;
}

/** Every account's expired rows, on the owner connection (retention-sweep.ts). */
export async function sweepStagedRows(now = new Date()): Promise<number> {
	const { count } = await db.protectionRestoreRow.deleteMany({
		where: { expiresAt: { lte: now } },
	});
	return count;
}
