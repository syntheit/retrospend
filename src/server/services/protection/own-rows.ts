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
	SEALED_COLUMNS,
	SEALED_TABLES,
} from "@retrospend/api-contract/protection-inventory";
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import type { db as globalDb } from "~/server/db";
import { Prisma } from "~prisma";
import { ProtectionSwitchError } from "./errors";
import { keyOf } from "./records";
import { type IdTarget, idsOfRow } from "./row-ids";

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

/** Which of these ids a table holds as another person's row. */
async function heldByOthers(
	db: Pick<typeof globalDb, "$queryRaw">,
	target: IdTarget,
	named: readonly string[],
	userId: string,
): Promise<Set<string>> {
	const { table } =
		target === "ProjectParticipant"
			? SEALED_COLUMNS[target]
			: SEALED_TABLES[target];
	// A membership with no choice on it has no record, and is still the person's own.
	const own =
		target === "ProjectParticipant"
			? Prisma.sql` AND NOT ("participantType" = 'user' AND "participantId" = ${userId})`
			: Prisma.empty;
	const found = await db.$queryRaw<{ id: string }[]>`
		SELECT "id" FROM ${Prisma.raw(`"${table}"`)}
		WHERE "id" = ANY(${[...named]}::text[])${own}`;
	return new Set(found.map((r) => r.id));
}

/**
 * Rows that name another person's row outside their foreign keys (row-ids.ts).
 * An id no row has is history of something deleted since, and is accepted: only
 * one that is in a table and not in the set is someone else's.
 */
async function foreignIds(
	db: Pick<typeof globalDb, "$queryRaw">,
	records: readonly WireRecord[],
	ids: ReadonlyMap<string, ReadonlySet<unknown>>,
	userId: string,
): Promise<WireRecord[]> {
	const named = new Map<IdTarget, Map<string, Set<WireRecord>>>();
	for (const record of records)
		for (const { id, targets } of idsOfRow(record.table, record.row))
			for (const target of targets) {
				if (ids.get(target)?.has(id)) continue;
				const byId = named.get(target) ?? new Map<string, Set<WireRecord>>();
				named.set(
					target,
					byId.set(id, (byId.get(id) ?? new Set()).add(record)),
				);
			}
	const out: WireRecord[] = [];
	for (const [target, byId] of named)
		for (const id of await heldByOthers(db, target, [...byId.keys()], userId))
			out.push(...(byId.get(id) ?? []));
	return out;
}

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
			...(await foreignIds(db, records, ids, userId)),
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
			id: keyOf(r).join(" "),
		})),
	);
}
