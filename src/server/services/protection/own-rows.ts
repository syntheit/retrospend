/**
 * Whether a set of rows is one account's and holds together: each row names
 * only the person and rows of the set. Turning off asks it of the rows a client
 * sent, which would otherwise reach another person's by a foreign key or by an
 * id inside JSON. Turning on asks it of the rows it is about to delete, so
 * nothing goes into the vault that could not come back out.
 */

import { PROBLEM_MAX_ROWS } from "@retrospend/api-contract/common";
import {
	recordSpec,
	SEALED_COLUMNS_MODELS,
	SEALED_MODELS,
	SEALED_TABLES,
	type SealedModel,
} from "@retrospend/api-contract/protection-inventory";
import { idsOfRow } from "@retrospend/api-contract/protection-row-ids";
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import type { db as globalDb } from "~/server/db";
import { Prisma } from "~prisma";
import { ProtectionSwitchError } from "./errors";
import {
	accountRows,
	columnsSpec,
	isSealedModel,
	keyOf,
	type Owner,
} from "./records";

/** The ids of the set, by model. */
function idsByModel(records: readonly WireRecord[]) {
	const ids = new Map<string, Set<unknown>>();
	for (const { table, row } of records) {
		const known = ids.get(table) ?? new Set();
		ids.set(table, known.add(row.id));
	}
	return ids;
}

/** Rows whose foreign keys name anything but the person and the rows of the set. A favorite names a public rate, which is not among them. */
function foreignRefs(
	records: readonly WireRecord[],
	ids: ReadonlyMap<string, ReadonlySet<unknown>>,
	userId: string,
): WireRecord[] {
	return records.filter(
		({ table, row }) =>
			(table === "User" && row.id !== userId) ||
			Object.entries(recordSpec(table).refs).some(([column, target]) => {
				const value = row[column];
				if (value === null || target === "ExchangeRate") return false;
				return target === "User"
					? value !== userId
					: !ids.get(target)?.has(value);
			}),
	);
}

/** Which of these ids a table holds: outside the set, so another person's. */
async function heldByOthers(
	db: Pick<typeof globalDb, "$queryRaw">,
	target: SealedModel,
	named: readonly string[],
): Promise<Set<string>> {
	const { table } = SEALED_TABLES[target];
	const found = await db.$queryRaw<{ id: string }[]>`
		SELECT "id" FROM ${Prisma.raw(`"${table}"`)}
		WHERE "id" = ANY(${[...named]}::text[])`;
	return new Set(found.map((r) => r.id));
}

/**
 * Rows that name another person's row outside their foreign keys
 * (api-contract, protection/row-ids.ts). An id no row has is history of
 * something deleted since, and is accepted: only one that is in a table and not
 * in the set is someone else's.
 */
async function foreignIds(
	db: Pick<typeof globalDb, "$queryRaw">,
	records: readonly WireRecord[],
	ids: ReadonlyMap<string, ReadonlySet<unknown>>,
): Promise<WireRecord[]> {
	const named = new Map<SealedModel, Map<string, Set<WireRecord>>>();
	for (const record of records)
		for (const { id, targets } of idsOfRow(record.table, record.row))
			for (const target of targets) {
				// A membership has no record of its own when nothing is chosen on it, and
				// only history names one (row-ids.test.ts).
				if (target === "ProjectParticipant" || ids.get(target)?.has(id))
					continue;
				const byId = named.get(target) ?? new Map<string, Set<WireRecord>>();
				named.set(
					target,
					byId.set(id, (byId.get(id) ?? new Set()).add(record)),
				);
			}
	const out: WireRecord[] = [];
	for (const [target, byId] of named)
		for (const id of await heldByOthers(db, target, [...byId.keys()]))
			out.push(...(byId.get(id) ?? []));
	return out;
}

/** A part of a spread expense can only be edited through its parent, so it names that one too. */
const namedBy = (record: WireRecord): string[] =>
	record.table === "Expense" && typeof record.row.parentId === "string"
		? [...keyOf(record), record.row.parentId]
		: keyOf(record);

/**
 * Refuses a set in which a row names another person's row, and says which rows
 * do: they are the caller's own, so they can file them again. The log gets the
 * tables only. Asked on the owner connection, which sees every row.
 */
export async function requireOwnRows(
	db: Pick<typeof globalDb, "$queryRaw">,
	records: readonly WireRecord[],
	userId: string,
): Promise<void> {
	const ids = idsByModel(records);
	const foreign = [
		...new Set([
			...foreignRefs(records, ids, userId),
			...(await foreignIds(db, records, ids)),
		]),
	];
	if (foreign.length === 0) return;
	const tables = [...new Set(foreign.map((r) => r.table))];
	console.error(
		`[protection] rows name rows outside the account: ${tables.join(", ")}`,
	);
	throw new ProtectionSwitchError(
		"rows_invalid",
		foreign.slice(0, PROBLEM_MAX_ROWS).map((r) => ({
			table: r.table,
			id: namedBy(r).join(" "),
		})),
	);
}

/**
 * Refuses while a row that is not the account's names one that is about to be
 * deleted: another person's expense under a category of this one, their leg on
 * an account, a membership of theirs. The foreign key would take that row along
 * or empty it, and nothing brings it back. Only the tables are logged and
 * nothing is sent: the rows are someone else's. The `link` columns of the
 * shared rows are not asked, since `recordLinks` keeps those for the turn-off.
 * It keeps only those on rows the person can still see: one on a shared row
 * they no longer see is emptied and does not come back.
 *
 * On the owner connection, after `lockRecords`: its locks keep a row from
 * coming to name one of these between this and the delete.
 */
export async function requireNamedByNoOther(
	db: Pick<typeof globalDb, "$queryRaw">,
	owner: Owner,
): Promise<void> {
	const naming = [
		...SEALED_MODELS,
		...SEALED_COLUMNS_MODELS.filter((m) => columnsSpec(m).rows === "member"),
	];
	const asked = naming.flatMap((model) =>
		Object.entries(recordSpec(model).refs).flatMap(([column, target]) => {
			if (!isSealedModel(target)) return [];
			const from = accountRows(model, owner);
			const to = accountRows(target, owner);
			return Prisma.sql`SELECT ${model}::text AS "model" WHERE EXISTS (
				SELECT 1 FROM ${from.table}
				WHERE NOT (${from.own}) AND ${Prisma.raw(`"${column}"`)} IN (
					SELECT "id" FROM ${to.table} WHERE ${to.own}))`;
		}),
	);
	const found = await db.$queryRaw<
		{ model: string }[]
	>`${Prisma.join(asked, " UNION ALL ")}`;
	if (found.length === 0) return;
	const models = [...new Set(found.map((r) => r.model))];
	console.error(
		`[protection] rows outside the account name its rows: ${models.join(", ")}`,
	);
	throw new ProtectionSwitchError("rows_invalid");
}
