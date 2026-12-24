/**
 * The commit that turns Advanced protection off (e2ee-plan-2026-12-24 part 6).
 * The phone opened every record and staged the rows (staging.ts); this writes
 * them into their tables, reads them back, and only when what is stored prints
 * the same digest does it delete the vault and set the state. A refusal
 * changes nothing: protection stays on.
 *
 * The rows come from a client, so they are written as the app role under
 * row-level security, and a row may name only the caller and rows sent with it
 * (`requireOwnRows`): a foreign key alone would accept a stranger's category.
 */
import type { TurnProtectionOff } from "@retrospend/api-contract";
import {
	recordSpec,
	SEALED_COLUMNS_MODELS,
	SEALED_MODELS,
	type SealedColumnsModel,
	type SealedModel,
} from "@retrospend/api-contract/protection-inventory";
import {
	fromWireRow,
	type WireRecord,
	type WireRow,
} from "@retrospend/api-contract/protection-rows";
import { sqlstateOf } from "~/server/db-contention";
import { withOwnerRole } from "~/server/db-tx";
import { Prisma } from "~prisma";
import { categoryNameIndexesFor } from "../category-name-index.service";
import { endSessions } from "../protection-keys/password-writes";
import { lockUser, lockVault, runCommit } from "./commit";
import { digestOf } from "./digest";
import { ProtectionSwitchError } from "./errors";
import { delegateOf, ownerOf, readAllRecords } from "./records";
import { readStaged } from "./staging";

type Tx = Prisma.TransactionClient;
type Link = Exclude<SealedColumnsModel, "User">;

const INSERT_BATCH = 500;

const only = (records: readonly WireRecord[], table: string): WireRow[] =>
	records.filter((r) => r.table === table).map((r) => r.row);

/**
 * Refuses a row that names anything but the caller and the rows sent with it.
 * A favorite names a public rate, which is not among them: one whose rate is
 * gone is left out by the caller.
 */
function requireOwnRows(records: readonly WireRecord[], userId: string): void {
	const ids = new Map<string, Set<unknown>>();
	for (const { table, row } of records) {
		const known = ids.get(table) ?? new Set();
		ids.set(table, known.add(row.id));
	}
	for (const { table, row } of records) {
		if (table === "User" && row.id !== userId)
			throw new ProtectionSwitchError("rows_invalid");
		for (const [column, target] of Object.entries(recordSpec(table).refs)) {
			const value = row[column];
			if (value === null || target === "ExchangeRate") continue;
			const own =
				target === "User" ? value === userId : ids.get(target)?.has(value);
			if (!own) throw new ProtectionSwitchError("rows_invalid");
		}
	}
}

/**
 * Refuses to delete a vault that holds records for a phone that sends nothing
 * back but the settings row every account has: a phone that could not open its
 * vault looks like that. An account with no rows says so (`nothingToRestore`).
 */
async function requireRows(
	tx: Tx,
	staged: readonly WireRecord[],
	headId: string,
): Promise<void> {
	if (staged.some((r) => r.table !== "User")) return;
	const held = await tx.$queryRaw<{ one: number }[]>`
		SELECT 1 AS "one" FROM "vault_record"
		WHERE "userId" = current_setting('app.current_user_id')
		  AND "deletedAt" IS NULL AND "id" <> ${headId} LIMIT 1`;
	if (held.length > 0) throw new ProtectionSwitchError("nothing_staged");
}

/** The favorites whose public rate still exists; the rate sync removes old ones. */
async function withLiveRates(
	tx: Tx,
	records: readonly WireRecord[],
): Promise<WireRecord[]> {
	const named = only(records, "ExchangeRateFavorite").map((r) =>
		String(r.exchangeRateId),
	);
	const live = new Set(
		(
			await tx.exchangeRate.findMany({
				where: { id: { in: named } },
				select: { id: true },
			})
		).map((r) => r.id),
	);
	return records.filter(
		(r) =>
			r.table !== "ExchangeRateFavorite" ||
			live.has(String(r.row.exchangeRateId)),
	);
}

/** A wire row as Prisma stores it: an empty JSON column is a database null. */
function toStored(model: WireRecord["table"], row: WireRow) {
	const { columns } = recordSpec(model);
	return Object.fromEntries(
		Object.entries(fromWireRow(model, row)).map(([column, value]) => [
			column,
			value === null && columns[column]?.startsWith("Json")
				? Prisma.DbNull
				: value,
		]),
	);
}

/**
 * Writes the whole rows in the inventory's order, with the foreign keys that
 * run in circles checked at the end (20261224200000). Text is sealed at rest
 * on the way, and a category gets its name index again.
 */
async function insertRows(
	tx: Tx,
	records: readonly WireRecord[],
): Promise<void> {
	await tx.$executeRaw`SET CONSTRAINTS ALL DEFERRED`;
	for (const model of SEALED_MODELS) {
		const rows = only(records, model);
		const indexes =
			model === "Category"
				? await categoryNameIndexesFor(
						tx,
						rows.map((r) => String(r.name)),
					)
				: null;
		const data = rows.map((row, i) => ({
			...toStored(model, row),
			...(indexes && { nameIndex: indexes[i] }),
		}));
		for (let i = 0; i < data.length; i += INSERT_BATCH)
			await delegateOf(tx, model).createMany({
				data: data.slice(i, i + INSERT_BATCH),
			});
	}
	await tx.$executeRaw`SET CONSTRAINTS ALL IMMEDIATE`;
	// The one rebuilt table: whatever changed in shared costs and rates while the
	// budget lived on the phone, its months are computed again from the start.
	const bookId = { in: only(records, "BudgetBook").map((b) => String(b.id)) };
	await tx.budgetDirty.deleteMany({ where: { bookId } });
	await tx.budgetDirty.createMany({
		data: bookId.in.map((id) => ({ bookId: id, fromMonth: 0 })),
	});
}

/**
 * What makes a shared row the caller's to link, beside the link being empty:
 * the ids come from a client. A shared row that is gone, or that someone filed
 * under their own category since, is passed over.
 */
const LINK_RULE: Record<Link, (userId: string) => Prisma.Sql> = {
	SharedTransaction: (userId) => Prisma.sql`
		(category_shown_on_split(v."categoryId", t."id")
		 OR project_role(t."projectId", ${userId}) IS NOT NULL)`,
	SplitParticipant: (userId) =>
		Prisma.sql`t."participantType" = 'user' AND t."participantId" = ${userId}`,
	ProjectParticipant: (userId) =>
		Prisma.sql`t."participantType" = 'user' AND t."participantId" = ${userId}`,
	Settlement: (userId) => Prisma.sql`t."kind" = 'FORGIVE' AND (
		(t."fromParticipantType" = 'user' AND t."fromParticipantId" = ${userId})
		OR (t."toParticipantType" = 'user' AND t."toParticipantId" = ${userId}))`,
};

/** Puts the person's own choices back on shared rows: their categories and envelopes, and how a project counts. Raw SQL, so "updatedAt" stays: it is the version other people's edits name. */
async function restoreLinks(
	tx: Tx,
	records: readonly WireRecord[],
	userId: string,
): Promise<void> {
	const enumOf: Record<string, string> = {
		categorySource: `"ShareCategorySource"`,
		budgetRouting: `"ProjectBudgetRouting"`,
	};
	const typeOf = (type: string | undefined) =>
		type?.startsWith("Boolean") ? "boolean" : "text";
	for (const model of SEALED_COLUMNS_MODELS) {
		if (model === "User") continue;
		const { table, columns, refs } = recordSpec(model);
		const names = Object.keys(columns).filter((c) => c !== "id");
		const [link] = Object.keys(refs);
		await tx.$executeRaw`
			UPDATE ${Prisma.raw(`"${table}"`)} t
			SET ${Prisma.join(
				names.map((c) =>
					Prisma.raw(`"${c}" = v."${c}"${enumOf[c] ? `::${enumOf[c]}` : ""}`),
				),
			)}
			FROM jsonb_to_recordset(${JSON.stringify(only(records, model))}::jsonb)
				AS v(${Prisma.raw(
					Object.keys(columns)
						.map((c) => `"${c}" ${typeOf(columns[c])}`)
						.join(", "),
				)})
			WHERE t."id" = v."id" AND t.${Prisma.raw(`"${link}"`)} IS NULL
			  AND ${LINK_RULE[model](userId)}`;
	}
}

/** The rows a restore must bring back exactly: all but the links, which follow the shared rows of today. */
const exact = (records: readonly WireRecord[]) =>
	records.filter(
		(r) => r.table === "User" || SEALED_MODELS.includes(r.table as SealedModel),
	);

/** Names the tables whose stored rows are not the ones sent. Table names only: a row must not reach a log. */
async function requireExact(
	sent: readonly WireRecord[],
	stored: readonly WireRecord[],
): Promise<void> {
	if ((await digestOf(sent)) === (await digestOf(stored))) return;
	const off: string[] = [];
	for (const model of [...SEALED_MODELS, "User" as const]) {
		const of = (rows: readonly WireRecord[]) =>
			digestOf(rows.filter((r) => r.table === model));
		if ((await of(sent)) !== (await of(stored))) off.push(model);
	}
	console.error(`[protection] rows not stored as sent: ${off.join(", ")}`);
	throw new ProtectionSwitchError("rows_invalid");
}

export async function turnProtectionOff(input: {
	userId: string;
	sessionId: string;
	body: TurnProtectionOff;
}): Promise<{ signedOut: number }> {
	const { userId, sessionId, body } = input;
	try {
		const proof = { authKey: body.authKey, sessionId };
		return await runCommit(userId, proof, async (tx) => {
			await withOwnerRole(tx, async () => {
				await lockUser(tx, userId, "ON");
				await lockVault(tx, userId, body.head);
			});
			const staged = await readStaged(tx, userId, new Date());
			if ((await digestOf(staged)) !== body.digest)
				throw new ProtectionSwitchError("stale");
			if (!body.nothingToRestore) await requireRows(tx, staged, body.head.id);
			requireOwnRows(staged, userId);
			const records = await withLiveRates(tx, staged);
			const [user] = only(records, "User");
			if (!user) throw new ProtectionSwitchError("rows_invalid");
			const { id: _, ...settings } = toStored("User", user);
			// First, or the guard trigger refuses every row below. Nobody else sees
			// it before the commit: they wait for the user row.
			await withOwnerRole(tx, () =>
				tx.user.update({
					where: { id: userId },
					select: { id: true },
					data: { protectionState: "OFF", ...settings },
				}),
			);
			await insertRows(tx, records);
			const owner = await withOwnerRole(tx, () => ownerOf(tx, userId));
			await requireExact(
				exact(records),
				await readAllRecords(tx, owner, [...SEALED_MODELS, "User"]),
			);
			return withOwnerRole(tx, async () => {
				await restoreLinks(tx, records, userId);
				await tx.$executeRaw`DELETE FROM "vault_record" WHERE "userId" = ${userId}`;
				await tx.protectionRestoreRow.deleteMany({ where: { userId } });
				// Another phone still holds records and actions for a vault that is
				// gone: it signs in again and starts from the state it finds.
				const signedOut = await endSessions(tx, userId, { keep: sessionId });
				await tx.eventLog.create({
					data: {
						eventType: "SETTINGS_UPDATED",
						userId,
						metadata: { reason: "protection_off" },
					},
				});
				return { signedOut };
			});
		});
	} catch (error) {
		// A row the tables refuse (a check, a taken id, a number too large, a name
		// no enum has): the phone's to mend.
		if (
			/^2[23]/.test(sqlstateOf(error) ?? "") ||
			error instanceof Prisma.PrismaClientValidationError
		)
			throw new ProtectionSwitchError("rows_invalid");
		throw error;
	}
}
