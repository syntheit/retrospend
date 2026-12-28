/**
 * The person's own choices on shared rows: the category of a shared expense and
 * of their share, how a project counts for them, and the envelope of a balance
 * they let go. Turning on takes them off the rows and keeps which rows had one
 * (`recordLinks`): ids, never the category. Turning off puts them back.
 *
 * The ids come back from a client, so a link is accepted for a row that was
 * linked when protection turned on, or where the route that sets such a link
 * would allow it now, asked of that rule's one owner. The first alone would
 * lose what was filed while protected; the second alone would lose the links of
 * someone who is a viewer now, left the project or is off the split. A category
 * chosen while protected follows the same rule. A shared row that is gone, that is
 * someone else's to file, or that has a value again, is passed over. A link on
 * a shared row the person could not see when protection turned on was never
 * kept, and does not come back.
 */
import {
	recordSpec,
	SEALED_COLUMNS,
	SEALED_COLUMNS_MODELS,
	type SealedColumnsModel,
} from "@retrospend/api-contract/protection-inventory";
import type {
	WireRecord,
	WireRow,
} from "@retrospend/api-contract/protection-rows";
import { CategoryNotFoundError } from "@retrospend/domain/expense-write/refusals";
import { Prisma } from "~prisma";
import {
	assertSharedRowCategory,
	isOwnCategory,
	writerOnSplit,
} from "../category/own";
import { sharedTransactionPermissions } from "../shared-expenses/transaction-detail";
import { ProtectionSwitchError } from "./errors";
import { takeRows } from "./held-rows";
import { columnsSpec } from "./records";

type Tx = Prisma.TransactionClient;
type Link = Exclude<SealedColumnsModel, "User">;

const READ_BATCH = 500;

/** Asks `ask` once per key: a person files thousands of rows under a few categories. */
function once<T>(
	ask: (key: string) => Promise<T>,
): (key: string) => Promise<T> {
	const asked = new Map<string, Promise<T>>();
	return (key) => {
		const known = asked.get(key) ?? ask(key);
		asked.set(key, known);
		return known;
	};
}

/**
 * The shared expenses this person may file under these categories: they may
 * edit the expense, and they made it or are on the split. A settled one counts
 * too: its category was there before, and no amount changes.
 */
async function sharedExpenses(
	tx: Tx,
	rows: readonly WireRow[],
	userId: string,
): Promise<WireRow[]> {
	const me = { participantType: "user" as const, participantId: userId };
	const allowed: WireRow[] = [];
	for (let i = 0; i < rows.length; i += READ_BATCH) {
		const part = rows.slice(i, i + READ_BATCH);
		const expenses = await tx.sharedTransaction.findMany({
			where: { id: { in: part.map((r) => String(r.id)) } },
			select: {
				id: true,
				projectId: true,
				createdByType: true,
				createdById: true,
				splitParticipants: {
					select: { participantType: true, participantId: true },
				},
			},
		});
		const byId = new Map(expenses.map((e) => [e.id, e]));
		// The answers depend on the project, who made it and who is on it only.
		const mayEdit = once(async (key) => {
			const [projectId, createdByType, createdById] = JSON.parse(key);
			const { canEdit } = await sharedTransactionPermissions(tx, me, {
				projectId,
				createdByType,
				createdById,
				isLocked: false,
			});
			return canEdit;
		});
		const mayFile = once(async (key) => {
			const [categoryId, onSplit] = JSON.parse(key);
			try {
				await assertSharedRowCategory(tx, me, categoryId, {
					writerOnSplit: onSplit,
				});
				return true;
			} catch (error) {
				if (error instanceof CategoryNotFoundError) return false;
				throw error;
			}
		});
		for (const row of part) {
			const expense = byId.get(String(row.id));
			if (!expense) continue;
			const { projectId, createdByType, createdById } = expense;
			const onSplit = writerOnSplit(me, expense, expense.splitParticipants);
			if (
				(await mayEdit(
					JSON.stringify([projectId, createdByType, createdById]),
				)) &&
				(await mayFile(JSON.stringify([row.categoryId, onSplit])))
			)
				allowed.push(row);
		}
	}
	return allowed;
}

/** Shares filed under an expense category of the person's own, as the budget's route asks. */
async function shares(
	tx: Tx,
	rows: readonly WireRow[],
	userId: string,
): Promise<WireRow[]> {
	const own = once((id) => isOwnCategory(tx, userId, id, "EXPENSE"));
	const allowed: WireRow[] = [];
	for (const row of rows)
		if (await own(String(row.categoryId))) allowed.push(row);
	return allowed;
}

/** Whose row it is, for the UPDATE of one that was not recorded. The expense's rule is asked above. */
const OWN_ROW: Record<Link, (userId: string) => Prisma.Sql> = {
	SharedTransaction: () => Prisma.sql`TRUE`,
	SplitParticipant: (userId) =>
		Prisma.sql`t."participantType" = 'user' AND t."participantId" = ${userId}`,
	ProjectParticipant: (userId) =>
		Prisma.sql`t."participantType" = 'user' AND t."participantId" = ${userId}`,
	// Only the person who is owed lets a balance go, and charges their envelope.
	Settlement: (userId) =>
		Prisma.sql`t."kind" = 'FORGIVE' AND t."toParticipantType" = 'user' AND t."toParticipantId" = ${userId}`,
};

const ENUM_OF: Readonly<Record<string, string>> = {
	categorySource: `"ShareCategorySource"`,
	budgetRouting: `"ProjectBudgetRouting"`,
};

const sqlType = (type: string | undefined) =>
	type?.startsWith("Boolean") ? "boolean" : "text";

/** The one place a link is put on a row: which rows take it, for the write and for the look after it. */
function linkSql(
	model: Link,
	rows: readonly WireRow[],
	userId: string,
	recorded: ReadonlySet<string>,
) {
	const { table } = columnsSpec(model);
	const { columns, refs } = recordSpec(model);
	const [link] = Object.keys(refs);
	const names = Object.keys(columns).filter((c) => c !== "id");
	const list = (of: (c: string) => string) =>
		Prisma.raw(names.map(of).join(", "));
	const value = (c: string) => `v."${c}"${ENUM_OF[c] ? `::${ENUM_OF[c]}` : ""}`;
	return {
		table: Prisma.raw(`"${table}"`),
		set: list((c) => `"${c}" = ${value(c)}`),
		differs: Prisma.sql`(${list((c) => `t."${c}"`)}) IS DISTINCT FROM (${list(value)})`,
		sent: Prisma.sql`jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
			AS v(${Prisma.raw(
				Object.keys(columns)
					.map((c) => `"${c}" ${sqlType(columns[c])}`)
					.join(", "),
			)})`,
		waits: Prisma.sql`t."id" = v."id" AND t.${Prisma.raw(`"${link}"`)} IS NULL
			AND (t."id" = ANY(${[...recorded]}::text[]) OR (${OWN_ROW[model](userId)}))`,
	};
}

/**
 * Puts the links on the rows, and looks whether every one is there: a link
 * that will not stay ends the commit, nothing is deleted, and the phone sends
 * its rows again. Nobody else holds one of the rows (`takeLinkedRows`).
 *
 * Raw SQL, so "updatedAt" stays: it is the version other people's edits name.
 */
async function write(
	tx: Tx,
	model: Link,
	rows: readonly WireRow[],
	userId: string,
	recorded: ReadonlySet<string>,
): Promise<void> {
	const sql = linkSql(model, rows, userId, recorded);
	await tx.$executeRaw`
		UPDATE ${sql.table} t SET ${sql.set}
		FROM ${sql.sent} WHERE ${sql.waits}`;
	const missed = await tx.$queryRaw<{ one: number }[]>`
		SELECT 1 AS "one" FROM ${sql.table} t, ${sql.sent}
		WHERE ${sql.waits} AND ${sql.differs} LIMIT 1`;
	if (missed.length > 0) throw new ProtectionSwitchError("stale");
}

/** The rows of one shared table among `records`. */
const linkRows = (records: readonly WireRecord[], model: Link) =>
	records.filter((r) => r.table === model).map((r) => r.row);

/**
 * Locks every shared row that gets a link back, on the owner connection, before
 * the commit writes anything. A row that somebody else is changing, or deletes
 * and writes anew under its old id, whatever code does it, is waited for first
 * (held-rows.ts): an UPDATE that waited for it would pass over the new one.
 */
export async function takeLinkedRows(
	tx: Tx,
	records: readonly WireRecord[],
): Promise<void> {
	for (const model of SEALED_COLUMNS_MODELS) {
		if (model === "User") continue;
		const ids = linkRows(records, model).map((row) => String(row.id));
		await takeRows(
			tx,
			Prisma.raw(`"${columnsSpec(model).table}"`),
			Prisma.sql`"id" = ANY(${ids}::text[])`,
			"NO KEY UPDATE",
		);
	}
}

/**
 * Keeps which shared rows are linked to a category or an envelope of the
 * person's, from the rows that were just digested, on the owner connection. A
 * membership is not kept: it is the person's own row as long as it exists.
 */
export async function recordLinks(
	tx: Tx,
	records: readonly WireRecord[],
	userId: string,
): Promise<void> {
	await tx.protectionSharedLink.deleteMany({ where: { userId } });
	await tx.protectionSharedLink.createMany({
		data: records
			.filter(
				({ table }) =>
					table in SEALED_COLUMNS &&
					columnsSpec(table as SealedColumnsModel).rows === "link",
			)
			.map(({ table, row }) => ({
				userId,
				entity: table,
				rowId: String(row.id),
			})),
	});
}

/** Puts every accepted link back and forgets the recorded ones, on the owner connection. */
export async function restoreLinks(
	tx: Tx,
	records: readonly WireRecord[],
	userId: string,
): Promise<void> {
	const linked = await tx.protectionSharedLink.findMany({
		where: { userId },
		select: { entity: true, rowId: true },
	});
	for (const model of SEALED_COLUMNS_MODELS) {
		if (model === "User") continue;
		const recorded = new Set(
			linked.filter((l) => l.entity === model).map((l) => l.rowId),
		);
		const sent = linkRows(records, model);
		const asked = sent.filter((r) => !recorded.has(String(r.id)));
		const allowed =
			model === "SharedTransaction"
				? await sharedExpenses(tx, asked, userId)
				: model === "SplitParticipant"
					? await shares(tx, asked, userId)
					: asked;
		await write(
			tx,
			model,
			[...sent.filter((r) => recorded.has(String(r.id))), ...allowed],
			userId,
			recorded,
		);
	}
	await tx.protectionSharedLink.deleteMany({ where: { userId } });
}
