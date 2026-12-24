/**
 * The commit that turns Advanced protection on (e2ee-plan-2026-12-24 part 6).
 * The phone has sealed every row, uploaded it and read it back; this checks
 * that what it sealed is what the server holds right now, deletes the plain
 * rows and every copy of them, and sets the state, in one transaction. A
 * refusal changes nothing. Files are listed in the commit and deleted after it
 * (pending-files.ts): a rolled-back turn-on never lost one, and a crash or a
 * failed delete leaves none behind.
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
import { endSessions } from "../protection-keys/password-writes";
import { accountPictures } from "../user-files.service";
import { clearAuditIds } from "./audit-ids";
import { lockUser, lockVault, runCommit } from "./commit";
import { digestOf } from "./digest";
import { ProtectionSwitchError } from "./errors";
import {
	deletePendingFilesById,
	listPendingFiles,
	type PendingFile,
} from "./pending-files";
import {
	columnsSpec,
	deleteRecords,
	keyOf,
	lockRecords,
	type Owner,
	ownerOf,
	readAllRecords,
} from "./records";

type Tx = Prisma.TransactionClient;

/** The one recovery method there is (P36): its wrap and its proof. */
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
 * Every other copy of a personal row (DROPPED_TABLES). `keepKey` is the
 * Idempotency-Key of this very request: its row holds no answer yet, and the
 * retry of a lost answer needs it.
 */
async function deleteCopies(
	tx: Tx,
	userId: string,
	keepKey: string,
): Promise<void> {
	await tx.pushDelivery.deleteMany({ where: { userId } });
	await tx.webhookDelivery.deleteMany({ where: { userId } });
	await deleteHiddenEvents(tx, userId);
	await tx.idempotencyKey.deleteMany({
		where: { userId, key: { not: keepKey } },
	});
	await tx.importJob.deleteMany({ where: { userId } });
	await tx.exportJob.deleteMany({ where: { userId } });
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
			// Never a file the row names that is not the account's.
			.filter((p) => !p.accountId || isPictureOf(p.accountId, p.path))
			.map(({ path }) => ({ store: "upload" as const, path })),
		...exports.flatMap(({ storagePath }) =>
			storagePath ? [{ store: "export" as const, path: storagePath }] : [],
		),
	];
}

/** Books first (their cascade takes every budget row), then accounts (theirs take the legs without moving a balance). */
const DELETE_ORDER: readonly SealedModel[] = [
	...new Set<SealedModel>(["BudgetBook", "AssetAccount", ...SEALED_MODELS]),
];

async function deleteRows(tx: Tx, owner: Owner): Promise<void> {
	// Deleting the accounts empties both ends of a transfer in one statement,
	// and the sync log's trigger cannot stamp one row twice: they are emptied
	// here, once.
	await tx.$executeRaw`
		UPDATE "transfer" SET "fromAccountId" = NULL, "toAccountId" = NULL
		WHERE "userId" = ${owner.userId}`;
	for (const model of DELETE_ORDER) await deleteRecords(tx, model, owner);
}

export async function turnProtectionOn(input: {
	userId: string;
	sessionId: string;
	idempotencyKey: string;
	body: TurnProtectionOn;
}): Promise<{ signedOut: number }> {
	const { userId, sessionId, body } = input;
	const proof = { authKey: body.authKey, sessionId };
	const done = await runCommit(userId, proof, async (tx) => {
		const { owner, held } = await withOwnerRole(tx, async () => {
			await lockUser(tx, userId, "OFF");
			await lockVault(tx, userId, body.head);
			await requireRecoveryKey(tx, userId);
			const owner = await ownerOf(tx, userId);
			await refuseSharedBudget(tx, owner);
			return { owner, held: await lockRecords(tx, owner) };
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
			const files = await listPendingFiles(tx, await filesOf(tx, userId));
			await clearAuditIds(tx, owner);
			await clearLinks(tx, records);
			await deleteRows(tx, owner);
			await deleteCopies(tx, userId, input.idempotencyKey);
			const signedOut = await endSessions(tx, userId, {
				keep: sessionId,
			});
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
	});
	await deletePendingFilesById(done.files);
	return { signedOut: done.signedOut };
}
