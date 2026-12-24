/**
 * The rows a phone sends back before protection is turned off. They wait here
 * as plain data (sealed at rest, like any user text) for the one commit that
 * writes them into their tables (turn-off.ts). They leave at that commit, at
 * an abort, or after a day.
 */
import type { StageProtectionRows } from "@retrospend/api-contract";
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
		return { table, row: toWireRow(table, row) };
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

/** The caller's staged rows that have not expired; only one model's when `only` names it. */
export async function readStaged(
	tx: Prisma.TransactionClient,
	userId: string,
	now: Date,
	only?: "AccountPicture",
): Promise<WireRecord[]> {
	const out: WireRecord[] = [];
	let after: string | undefined;
	for (;;) {
		const batch = await tx.protectionRestoreRow.findMany({
			where: {
				userId,
				expiresAt: { gt: now },
				...(after && { id: { gt: after } }),
				...(only && { recordKey: { startsWith: `["${only}",` } }),
			},
			orderBy: { id: "asc" },
			take: READ_BATCH,
			select: { id: true, userId: true, rowText: true },
		});
		for (const { rowText } of batch)
			out.push(JSON.parse(rowText) as { table: never; row: WireRow });
		after = batch.at(-1)?.id;
		if (batch.length < READ_BATCH) return out;
	}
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
