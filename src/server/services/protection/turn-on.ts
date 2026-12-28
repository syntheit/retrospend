/**
 * The commit that turns Advanced protection on (e2ee-plan-2026-12-24 part 6).
 * The phone has sealed every row, uploaded it and read it back; this checks
 * that what it sealed is what the server holds right now, deletes the plain
 * rows and every copy of them, and sets the state, in one transaction. A
 * refusal changes nothing. Files are listed in the commit and deleted after it
 * (pending-files.ts): a rolled-back turn-on never lost one, and a crash or a
 * failed delete leaves none behind. The planner's statistics, which hold values
 * of the rows, are made again the same way (statistics.ts).
 *
 * Shared rows stay, without the person's own category and envelope: the phone
 * sealed those links with the rows (SEALED_COLUMNS).
 */
import type { TurnProtectionOn } from "@retrospend/api-contract";
import {
	SEALED_COLUMNS,
	SEALED_COLUMNS_MODELS,
	SEALED_MODELS,
	type SealedModel,
} from "@retrospend/api-contract/protection-inventory";
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import { withOwnerRole } from "~/server/db-tx";
import { Prisma } from "~prisma";
import { isPictureOf } from "../accounts/picture";
import { deleteHiddenEvents } from "../events/feed";
import { PERSONAL_NOTICES } from "../notifications";
import { endSessions } from "../protection-keys/password-writes";
import { accountPictures } from "../user-files.service";
import {
	type AuditSearch,
	clearAuditIds,
	findAuditEntries,
	takeAuditEntries,
} from "./audit-ids";
import { lockUser, lockVault, runCommit } from "./commit";
import { digestOf } from "./digest";
import { ProtectionSwitchError } from "./errors";
import { recordLinks } from "./links";
import { requireNamedByNoOther, requireOwnRows } from "./own-rows";
import {
	deletePendingFilesById,
	listPendingFiles,
	type PendingFile,
} from "./pending-files";
import { requireReceiptRoom } from "./receipts";
import {
	columnsSpec,
	deleteRecords,
	keyOf,
	lockRecords,
	type Owner,
	ownerOf,
	readAllRecords,
} from "./records";
import { askForStatistics, refreshStatistics } from "./statistics";
import { refuseWaitingImport } from "./waiting-import";

type Tx = Prisma.TransactionClient;

/** The one recovery method there is: its wrap and its proof. That the person kept the key is the phone's to ask (P36). */
async function requireRecoveryKey(tx: Tx, userId: string): Promise<void> {
	const [set] = await tx.$queryRaw<{ ready: boolean }[]>`
		SELECT s."recoveryHash" IS NOT NULL AND EXISTS (
			SELECT 1 FROM "protection_key_wrap" w
			WHERE w."userId" = s."userId" AND w."role" = 'ak-recovery'
		) AS "ready"
		FROM "protection_key_set" s WHERE s."userId" = ${userId}`;
	if (!set?.ready) throw new ProtectionSwitchError("recovery_missing");
}

/**
 * A book with another member stays on the server, but it names the person's
 * categories, accounts and templates, and deleting those would take the
 * other member's links with them. No screen makes such a book today.
 */
async function refuseSharedBudget(tx: Tx, owner: Owner): Promise<void> {
	const shared = await tx.budgetMember.count({
		where: { userId: owner.userId, bookId: { notIn: [...owner.books] } },
	});
	if (shared > 0) throw new ProtectionSwitchError("shared_budget");
}

/** A cleared value as SQL: a constant of the inventory, never input. */
const literal = (value: string | boolean | null) =>
	Prisma.raw(typeof value === "string" ? `'${value}'` : String(value));

/**
 * Clears the person's own choices on shared rows, which the phone sealed. The
 * foreign keys would null a category or an envelope, but not where it came from
 * or how a project counts. One UPDATE a row, so a check that ties two columns
 * holds, and raw SQL, so the row's own "updatedAt" (the version other people's edits name) stays.
 */
async function clearLinks(
	tx: Tx,
	records: readonly WireRecord[],
): Promise<void> {
	for (const model of SEALED_COLUMNS_MODELS) {
		if (model === "User") continue;
		const ids = records
			.filter((r) => r.table === model)
			.map((r) => keyOf(r)[0]);
		const { table, cleared } = columnsSpec(model);
		const sets = Object.entries(cleared).map(
			([column, value]) =>
				Prisma.sql`${Prisma.raw(`"${column}"`)} = ${literal(value)}`,
		);
		await tx.$executeRaw`
			UPDATE ${Prisma.raw(`"${table}"`)} SET ${Prisma.join(sets)}
			WHERE "id" = ANY(${ids}::text[])`;
	}
}

/**
 * Every other copy of a personal row (DROPPED_TABLES, and the old notices that
 * may name one). `keepKey` is the
 * Idempotency-Key of this very request: its row holds no answer yet, and the
 * retry of a lost answer needs it. The import jobs are over, every one
 * (waiting-import.ts).
 */
async function deleteCopies(
	tx: Tx,
	userId: string,
	keepKey: string,
	categories: string[],
): Promise<void> {
	// What other people's undos would put on shared rows, too.
	await tx.undoStashCategory.deleteMany({
		where: { categoryId: { in: categories } },
	});
	await tx.pushDelivery.deleteMany({ where: { userId } });
	await tx.webhookDelivery.deleteMany({ where: { userId } });
	await deleteHiddenEvents(tx, userId);
	await tx.idempotencyKey.deleteMany({
		where: { userId, key: { not: keepKey } },
	});
	await tx.importJob.deleteMany({ where: { userId } });
	await tx.exportJob.deleteMany({ where: { userId } });
	await tx.notification.deleteMany({
		where: { userId, type: { in: PERSONAL_NOTICES } },
	});
}

/** What is on disk: uploaded account pictures, live and held for an undo, and finished exports. */
async function filesOf(tx: Tx, userId: string): Promise<PendingFile[]> {
	const pictures = await accountPictures(tx, userId);
	const exports = await tx.exportJob.findMany({
		where: { userId, storagePath: { not: null } },
		select: { storagePath: true },
	});
	return [
		...pictures
			// Never a file the row names that is not the account's: the deletion
			// goes by the path alone, and it could be another account's picture.
			.filter((p) => !p.accountId || isPictureOf(p.accountId, p.path))
			.map(({ path }) => ({ store: "upload" as const, path })),
		...exports.flatMap(({ storagePath }) =>
			storagePath ? [{ store: "export" as const, path: storagePath }] : [],
		),
	];
}

const EMPTY_BATCH = 500;

/**
 * A table goes before the tables it names, so no ON DELETE SET NULL finds rows to empty:
 * emptying 100,000 expenses' categories took three minutes. That is the order a
 * restore writes them in, turned around, which a test holds to the foreign keys.
 * Some name each other in a circle or have a trigger to spare: the accounts go
 * first of those (their cascade takes the legs without moving a balance), and
 * a book takes its envelopes, which name it back.
 * src/test/migrations/protection-restore.pg.test.ts checks this list too.
 */
const CHILDREN_FIRST = [...SEALED_MODELS].reverse();
export const DELETE_ORDER: readonly SealedModel[] = [
	...new Set<SealedModel>([
		...CHILDREN_FIRST.slice(0, CHILDREN_FIRST.indexOf("Envelope")),
		"AssetAccount",
		"Transfer",
		"Expense",
		"BudgetBook",
		...CHILDREN_FIRST,
	]),
];

async function deleteRows(tx: Tx, owner: Owner): Promise<void> {
	// Deleting the accounts empties both ends of a transfer in one statement, and
	// both accounts an envelope names, and the sync log's trigger cannot stamp one
	// row twice: they are emptied here, once.
	await tx.envelope.updateMany({
		where: {
			bookId: { in: [...owner.books] },
			OR: [
				{ targetLiabilityId: { not: null } },
				{ wealthAccountId: { not: null } },
			],
		},
		data: { targetLiabilityId: null, wealthAccountId: null },
	});
	// In parts, because that trigger compares every updated row of a statement
	// with every other.
	for (;;) {
		const emptied = await tx.$executeRaw`
			UPDATE "transfer" SET "fromAccountId" = NULL, "toAccountId" = NULL
			WHERE "id" IN (
				SELECT "id" FROM "transfer" WHERE "userId" = ${owner.userId}
				  AND ("fromAccountId" IS NOT NULL OR "toAccountId" IS NOT NULL)
				LIMIT ${EMPTY_BATCH})`;
		if (emptied < EMPTY_BATCH) break;
	}
	for (const model of DELETE_ORDER) await deleteRecords(tx, model, owner);
}

/** The commit's own work, under its locks. */
async function commitOn(
	tx: Tx,
	input: {
		userId: string;
		sessionId: string;
		idempotencyKey: string;
		body: TurnProtectionOn;
	},
	audit: AuditSearch,
): Promise<{ files: string[]; signedOut: number }> {
	const { userId, sessionId, body } = input;
	const { owner, held, entries } = await withOwnerRole(tx, async () => {
		await lockUser(tx, userId, "OFF");
		await lockVault(tx, userId, body.head);
		await requireRecoveryKey(tx, userId);
		const owner = await ownerOf(tx, userId);
		await refuseSharedBudget(tx, owner);
		await refuseWaitingImport(tx, userId);
		await requireReceiptRoom(tx, userId);
		const held = await lockRecords(tx, owner);
		const entries = await takeAuditEntries(tx, owner, audit);
		return { owner, held, entries };
	});
	const records = await readAllRecords(tx, owner);
	if ((await digestOf(records)) !== body.digest)
		throw new ProtectionSwitchError("stale");
	// The rows about to go are the rows that were digested: one the person's
	// own read did not return (a row hidden from its owner) was never sealed.
	for (const [model, count] of held)
		if (records.filter((r) => r.table === model).length !== count)
			throw new Error(`${model} has rows its owner cannot read`);

	return withOwnerRole(tx, async () => {
		// What turning off would refuse to write back is not deleted.
		await requireOwnRows(tx, records, userId);
		await requireNamedByNoOther(tx, owner);
		const files = await listPendingFiles(tx, await filesOf(tx, userId));
		await clearAuditIds(tx, owner, entries);
		await recordLinks(tx, records, userId);
		await clearLinks(tx, records);
		await deleteRows(tx, owner);
		await deleteCopies(
			tx,
			userId,
			input.idempotencyKey,
			records
				.filter((r) => r.table === "Category")
				.map((r) => String(r.row.id)),
		);
		await askForStatistics(tx);
		const signedOut = await endSessions(tx, userId, { keep: sessionId });
		await tx.user.update({
			where: { id: userId },
			select: { id: true },
			data: {
				protectionState: "ON",
				...SEALED_COLUMNS.User.cleared,
				defaultAccounts: Prisma.DbNull,
			},
		});
		await tx.eventLog.create({
			data: {
				eventType: "SETTINGS_UPDATED",
				userId,
				metadata: { reason: "protection_on" },
			},
		});
		return { files, signedOut };
	});
}

export async function turnProtectionOn(input: {
	userId: string;
	sessionId: string;
	idempotencyKey: string;
	body: TurnProtectionOn;
}): Promise<{ signedOut: number }> {
	const { userId, sessionId, body } = input;
	const done = await runCommit({
		userId,
		proof: { authKey: body.authKey, sessionId },
		from: "OFF",
		prepare: () => findAuditEntries(userId),
		work: (tx, audit) => commitOn(tx, input, audit),
	});
	await deletePendingFilesById(done.files);
	// Seconds on a large server, and nothing the phone has to wait for.
	void refreshStatistics();
	return { signedOut: done.signedOut };
}
