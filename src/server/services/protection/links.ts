/**
 * The person's own choices on shared rows, put back at turn-off: the category
 * of a shared expense and of their share, how a project counts for them, and
 * the envelope of a balance they let go. The ids come from a client, so each
 * link is held to the rule of the route that sets it, asked of that rule's one
 * owner. A shared row that is gone, that is someone else's to file, or that has
 * a value again, is passed over.
 */
import {
	recordSpec,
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

/** Whose row it is, for the UPDATE. The expense's rule is asked above. */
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

/** Raw SQL, so "updatedAt" stays: it is the version other people's edits name. */
async function write(
	tx: Tx,
	model: Link,
	table: string,
	rows: readonly WireRow[],
	userId: string,
): Promise<void> {
	const { columns, refs } = recordSpec(model);
	const names = Object.keys(columns).filter((c) => c !== "id");
	const [link] = Object.keys(refs);
	await tx.$executeRaw`
		UPDATE ${Prisma.raw(`"${table}"`)} t
		SET ${Prisma.join(
			names.map((c) =>
				Prisma.raw(`"${c}" = v."${c}"${ENUM_OF[c] ? `::${ENUM_OF[c]}` : ""}`),
			),
		)}
		FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
			AS v(${Prisma.raw(
				Object.keys(columns)
					.map((c) => `"${c}" ${sqlType(columns[c])}`)
					.join(", "),
			)})
		WHERE t."id" = v."id" AND t.${Prisma.raw(`"${link}"`)} IS NULL
		  AND ${OWN_ROW[model](userId)}`;
}

/** Puts every allowed link back, on the owner connection. */
export async function restoreLinks(
	tx: Tx,
	records: readonly WireRecord[],
	userId: string,
): Promise<void> {
	for (const model of SEALED_COLUMNS_MODELS) {
		if (model === "User") continue;
		const sent = records.filter((r) => r.table === model).map((r) => r.row);
		const rows =
			model === "SharedTransaction"
				? await sharedExpenses(tx, sent, userId)
				: model === "SplitParticipant"
					? await shares(tx, sent, userId)
					: sent;
		await write(tx, model, columnsSpec(model).table, rows, userId);
	}
}
