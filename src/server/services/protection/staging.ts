/**
 * The rows a phone sends back before protection is turned off. They wait here
 * as plain data (sealed at rest, like any user text) for the one commit that
 * writes them into their tables (turn-off.ts). They leave at that commit, at
 * an abort, or after a day.
 */
import { createHash } from "node:crypto";
import {
	AVATAR_MAX_BYTES,
	STAGED_MAX_BYTES,
	STAGED_MAX_ROWS,
	type StageProtectionRows,
} from "@retrospend/api-contract";
import {
	isRecordModel,
	type SealedFileModel,
} from "@retrospend/api-contract/protection-inventory";
import {
	recordKey,
	toWireRow,
	type WireRecord,
	type WireRow,
	WireValueError,
} from "@retrospend/api-contract/protection-rows";
import { db, type db as globalDb } from "~/server/db";
import { lockName } from "~/server/db.sql";
import { userTransaction, withOwnerRole } from "~/server/db-tx";
import type { Prisma } from "~prisma";
import { lockUser } from "./commit";
import { ProtectionSwitchError } from "./errors";
import { MAX_PICTURES, requirePicturesFit } from "./pictures";

export const STAGED_TTL_MS = 24 * 60 * 60 * 1000;
const READ_BATCH = 1000;
/** How the key of a waiting picture begins (`keyText`). */
const PICTURE_KEYS = `${JSON.stringify(["AccountPicture" satisfies SealedFileModel]).slice(0, -1)},`;

/**
 * Fewest bytes of a row for each JSON value in it. The commit holds every row in
 * memory as objects: 20 MB of `{},{},` take it over 3 GB. A real row has 17 or
 * more (a closed month, the densest there is).
 */
const BYTES_PER_VALUE = 8;

/**
 * Most bytes of a page's settings. A key of its own in every object is what
 * takes the most memory once parsed, eleven times its length, and only here
 * are the keys whatever the page likes: a choice for each of more than a
 * thousand categories fits.
 */
const MAX_SETTINGS_BYTES = 64 * 1024;

function valuesIn(value: unknown): number {
	if (typeof value !== "object" || value === null) return 1;
	let count = 1;
	for (const inner of Object.values(value)) count += valuesIn(inner);
	return count;
}

/** What waits for the commit, as its JSON. */
function textOf(record: WireRecord): string {
	const text = JSON.stringify(record);
	if (record.table === "UserPageSetting" && text.length > MAX_SETTINGS_BYTES)
		throw new ProtectionSwitchError("rows_invalid");
	if (valuesIn(record.row) * BYTES_PER_VALUE > text.length)
		throw new ProtectionSwitchError("rows_invalid");
	return text;
}

/**
 * Refuses (`rows_full`) when more waits for the account than any vault holds,
 * or more pictures than one turn-off may bring back, expired rows that the
 * sweep has not taken yet included. Asked after the rows are written, in their
 * transaction: the lock is held to its end, so of parts sent at once the later
 * one counts the earlier one too.
 */
export async function requireStagedRoom(
	tx: Prisma.TransactionClient,
	userId: string,
): Promise<void> {
	await lockName(tx, `staged-room:${userId}`);
	const [held] = await tx.$queryRaw<
		{ rows: number; bytes: number; pictures: number }[]
	>`
		SELECT count(*)::int AS "rows",
		       count(*) FILTER (WHERE starts_with("recordKey", ${PICTURE_KEYS}))::int AS "pictures",
		       coalesce(sum(octet_length("rowText")), 0)::float8 AS "bytes"
		FROM "protection_restore_row" WHERE "userId" = ${userId}`;
	if (
		!held ||
		held.rows > STAGED_MAX_ROWS ||
		held.bytes > STAGED_MAX_BYTES ||
		held.pictures > MAX_PICTURES
	)
		throw new ProtectionSwitchError("rows_full");
}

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
	const texts = [...records].map(
		([key, record]) => [key, textOf(record)] as const,
	);
	// Before anything waits: a turn-off then never takes its turn for one of these.
	await requirePicturesFit(records.values());
	const expiresAt = new Date(now.getTime() + STAGED_TTL_MS);
	return userTransaction(userDb, userId, async (tx) => {
		// Held to the end: a commit or another switch waits, and no row lands
		// here after one turned protection off.
		await withOwnerRole(tx, () => lockUser(tx, userId, "ON", "SHARE"));
		await tx.protectionRestoreRow.deleteMany({
			where: { userId, recordKey: { in: [...records.keys()] } },
		});
		await tx.protectionRestoreRow.createMany({
			data: texts.map(([recordKey, rowText]) => ({
				userId,
				recordKey,
				rowText,
				expiresAt,
			})),
		});
		await requireStagedRoom(tx, userId);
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
	let after: string | undefined;
	for (;;) {
		const batch = await tx.protectionRestoreRow.findMany({
			where: {
				userId,
				expiresAt: { gt: now },
				...(after !== undefined && { recordKey: { gt: after } }),
			},
			// The order of the unique index: by id, every page sorts all the rows.
			orderBy: { recordKey: "asc" },
			take: READ_BATCH,
			select: { id: true, userId: true, recordKey: true, rowText: true },
		});
		after = batch.at(-1)?.recordKey;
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
