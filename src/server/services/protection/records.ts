/**
 * The sealed-class rows of one account, read by the inventory
 * (packages/api-contract/src/protection/inventory.ts): the export route pages
 * them, the commit that turns protection on digests, locks and deletes them,
 * and the restore reads back what it wrote. This file is the one place that
 * says which rows are the account's; a budget book's owner is the database's
 * rule (`protection_book_owner`), asked once per transaction.
 *
 * `readRecords` runs as the app role, so row-level security holds on top of the
 * clause, and through the user's crypto client, so text comes out opened.
 */
import {
	RECORD_MODELS,
	type RecordModel,
	recordSpec,
	SEALED_COLUMNS,
	SEALED_COLUMNS_MODELS,
	SEALED_MODELS,
	SEALED_TABLES,
	type SealedColumns,
	type SealedColumnsModel,
	type SealedModel,
	type SealedTable,
} from "@retrospend/api-contract/protection-inventory";
import {
	recordKey,
	toWireRow,
	type WireRecord,
} from "@retrospend/api-contract/protection-rows";
import type { db as globalDb } from "~/server/db";
import { Prisma } from "~prisma";
import { takeRows } from "./held-rows";
import { readPictures, withoutPicturePath } from "./pictures";

type Tx = Prisma.TransactionClient;
type Row = Record<string, unknown>;

/** What finds an account's rows: who it is, and the ids shared rows point at. */
export interface Owner {
	readonly userId: string;
	/** The personal budget books (almost always one). */
	readonly books: readonly string[];
}

/** The model calls this module makes, whichever model it is. */
interface Delegate {
	findMany(args: Row): Promise<Row[]>;
	createMany(args: Row): Promise<{ count: number }>;
}

/** The Prisma delegate of a model named at run time. */
export const delegateOf = (
	tx: Tx,
	model: SealedModel | SealedColumnsModel,
): Delegate =>
	(tx as unknown as Record<string, Delegate>)[
		model.charAt(0).toLowerCase() + model.slice(1)
	] as Delegate;

export const sealedSpec = (model: SealedModel): SealedTable =>
	SEALED_TABLES[model];

export const columnsSpec = (model: SealedColumnsModel): SealedColumns =>
	SEALED_COLUMNS[model];

export const isSealedModel = (model: string): model is SealedModel =>
	Object.hasOwn(SEALED_TABLES, model);

/** On the owner connection: the app role may not ask who a book belongs to. */
export async function ownerOf(
	db: Pick<typeof globalDb, "$queryRaw">,
	userId: string,
): Promise<Owner> {
	const books = await db.$queryRaw<{ id: string }[]>`
		SELECT "id" FROM "budget_book"
		WHERE "createdById" = ${userId} AND protection_book_owner("id") = ${userId}
		ORDER BY "id"`;
	return { userId, books: books.map((b) => b.id) };
}

/** A whole-row table's own rows, for a model call. */
function sealedWhere(spec: SealedTable, owner: Owner): Row {
	if (spec.owner === "creator") return { id: { in: owner.books } };
	if (spec.owner === "book") return { bookId: { in: owner.books } };
	return {
		userId: owner.userId,
		...(spec.plainRows && {
			NOT: { [spec.plainRows.column]: spec.plainRows.value },
		}),
	};
}

/** The same rows, for SQL: what the commit locks, counts and deletes. */
function sealedSql(spec: SealedTable, owner: Owner): Prisma.Sql {
	const books = [...owner.books];
	if (spec.owner === "creator") return Prisma.sql`"id" = ANY(${books}::text[])`;
	if (spec.owner === "book")
		return Prisma.sql`"bookId" = ANY(${books}::text[])`;
	const plain = spec.plainRows
		? Prisma.sql` AND ${Prisma.raw(`"${spec.plainRows.column}"`)}::text <> ${spec.plainRows.value}`
		: Prisma.empty;
	return Prisma.sql`"userId" = ${owner.userId}${plain}`;
}

const tableSql = (name: string) => Prisma.raw(`"${name}"`);

/** The one column of a `link` table that names a sealed row, and that row's model. */
function linkOf(model: SealedColumnsModel): [string, SealedModel] {
	const [link] = Object.entries(recordSpec(model).refs);
	if (!link) throw new Error(`${model} has no link`);
	return link as [string, SealedModel];
}

/** Where a model's records are, for a model call. */
async function whereOf(
	tx: Tx,
	model: SealedModel | SealedColumnsModel,
	owner: Owner,
): Promise<Row> {
	if (isSealedModel(model)) return sealedWhere(sealedSpec(model), owner);
	const { rows, cleared } = columnsSpec(model);
	if (rows === "self") return { id: owner.userId };
	if (rows === "member")
		return {
			participantType: "user",
			participantId: owner.userId,
			OR: Object.entries(cleared).map(([column, value]) => ({
				NOT: { [column]: value },
			})),
		};
	const [column, target] = linkOf(model);
	const ids = await delegateOf(tx, target).findMany({
		where: sealedWhere(sealedSpec(target), owner),
		select: { id: true },
	});
	return { [column]: { in: ids.map((r) => r.id) } };
}

/**
 * What the commit locks of a table that stays: the rows above, and for a
 * membership every one of the person's, since a choice being made right now is
 * on a row that has none yet.
 */
function columnsLockSql(model: SealedColumnsModel, owner: Owner): Prisma.Sql {
	const { rows } = columnsSpec(model);
	if (rows === "self") return Prisma.sql`"id" = ${owner.userId}`;
	if (rows === "member")
		return Prisma.sql`"participantType" = 'user' AND "participantId" = ${owner.userId}`;
	const [column, target] = linkOf(model);
	const spec = sealedSpec(target);
	return Prisma.sql`${Prisma.raw(`"${column}"`)} IN (
		SELECT "id" FROM ${tableSql(spec.table)} WHERE ${sealedSql(spec, owner)})`;
}

/** Rows whose key sorts after `after`, in key order. */
function afterKey(key: readonly string[], after: readonly string[]): Row {
	return {
		OR: key.map((column, i) => ({
			...Object.fromEntries(key.slice(0, i).map((k, j) => [k, after[j]])),
			[column]: { gt: after[i] },
		})),
	};
}

/** One model's records in key order, after `page.after` and at most `page.take` when given. */
export async function readRecords(
	tx: Tx,
	model: RecordModel,
	owner: Owner,
	page: { after?: readonly string[]; take?: number } = {},
): Promise<WireRecord[]> {
	if (model === "AccountPicture") {
		const rows = await readPictures(tx, owner.userId, page.after?.[0]);
		return rows
			.slice(0, page.take)
			.map((row) => ({ table: model, row: toWireRow(model, row) }));
	}
	const spec = recordSpec(model);
	const where = await whereOf(tx, model, owner);
	const rows = await delegateOf(tx, model).findMany({
		where: page.after
			? { AND: [where, afterKey(spec.key, page.after)] }
			: where,
		orderBy: spec.key.map((column) => ({ [column]: "asc" })),
		select: Object.fromEntries(
			Object.keys(spec.columns).map((column) => [column, true]),
		),
		...(page.take && { take: page.take }),
	});
	const sealed =
		model === "AssetAccount"
			? await Promise.all(rows.map(withoutPicturePath))
			: rows;
	return sealed.map((row) => ({ table: model, row: toWireRow(model, row) }));
}

/** A record's own primary key values. */
export const keyOf = (record: WireRecord): string[] =>
	recordKey(record).slice(1);

/** Every record of the account, in the inventory's order. */
export async function readAllRecords(
	tx: Tx,
	owner: Owner,
	models: readonly RecordModel[] = RECORD_MODELS,
): Promise<WireRecord[]> {
	const out: WireRecord[] = [];
	for (const model of models)
		for (const record of await readRecords(tx, model, owner)) out.push(record);
	return out;
}

/** The table of a model, and which of its rows are the account's, for what the commit locks and asks. */
export function accountRows(
	model: SealedModel | SealedColumnsModel,
	owner: Owner,
): { table: Prisma.Sql; own: Prisma.Sql } {
	return isSealedModel(model)
		? {
				table: tableSql(sealedSpec(model).table),
				own: sealedSql(sealedSpec(model), owner),
			}
		: {
				table: tableSql(columnsSpec(model).table),
				own: columnsLockSql(model, owner),
			};
}

/**
 * Locks every row the records come from, on the owner connection, and returns
 * how many each whole-row table holds. The guard trigger makes a writer hold
 * the user row, but a DELETE and a change of a shared link do not take it: a row
 * one of those holds ends the attempt (held-rows.ts). Categories and envelopes
 * come first by being whole-row tables: a writer that is just setting a link
 * holds its target.
 */
export async function lockRecords(
	tx: Tx,
	owner: Owner,
): Promise<Map<SealedModel, number>> {
	const counts = new Map<SealedModel, number>();
	for (const model of [...SEALED_MODELS, ...SEALED_COLUMNS_MODELS]) {
		// A row that stays is only kept from changing: other people's rows still
		// point at it while the commit runs. A row about to go is locked whole, so
		// no row can come to name it (a foreign key asks for a key share lock):
		// requireNamedByNoOther stands on that.
		const strength = isSealedModel(model) ? "UPDATE" : "NO KEY UPDATE";
		const { table, own } = accountRows(model, owner);
		const count = await takeRows(tx, table, own, strength);
		if (isSealedModel(model)) counts.set(model, count);
	}
	// And what waits for other people's undos and names a category of these: an
	// undo that is running deletes its rows before it is done.
	const category = accountRows("Category", owner);
	await takeRows(
		tx,
		tableSql("undo_stash_category"),
		Prisma.sql`"categoryId" IN (SELECT "id" FROM ${category.table} WHERE ${category.own})`,
		"UPDATE",
	);
	return counts;
}

/** Deletes a whole-row table's own rows, on the owner connection. */
export async function deleteRecords(
	tx: Tx,
	model: SealedModel,
	owner: Owner,
): Promise<void> {
	const spec = sealedSpec(model);
	await tx.$executeRaw`DELETE FROM ${tableSql(spec.table)} WHERE ${sealedSql(spec, owner)}`;
}
