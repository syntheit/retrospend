/**
 * Whether a set of rows is one account's and holds together: each row names
 * only the person and rows of the set. Turning off asks it of the rows a client
 * sent, which would otherwise reach another person's by a foreign key or by an
 * id inside JSON. Turning on asks it of the rows it is about to delete, so
 * nothing goes into the vault that could not come back out.
 */
import {
	recordSpec,
	SEALED_COLUMNS,
	SEALED_TABLES,
} from "@retrospend/api-contract/protection-inventory";
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import type { db as globalDb } from "~/server/db";
import { Prisma } from "~prisma";
import { ProtectionSwitchError } from "./errors";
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

/**
 * Refuses a row whose foreign keys name anything but the person and the rows of
 * the set. A favorite names a public rate, which is not among them.
 */
export function requireOwnRefs(
	records: readonly WireRecord[],
	userId: string,
): void {
	const ids = idsByModel(records);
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
 * Refuses a row that names another person's row outside its foreign keys
 * (row-ids.ts). An id no row has is history of something deleted since, and is
 * accepted: only one that is in a table and not in the set is someone else's.
 * Asked on the owner connection, which sees every row.
 */
export async function requireOwnIds(
	db: Pick<typeof globalDb, "$queryRaw">,
	records: readonly WireRecord[],
	userId: string,
): Promise<void> {
	const ids = idsByModel(records);
	const others = new Map<IdTarget, Set<string>>();
	for (const { table, row } of records)
		for (const { id, targets } of idsOfRow(table, row))
			for (const target of targets)
				if (!ids.get(target)?.has(id))
					others.set(target, (others.get(target) ?? new Set()).add(id));
	for (const [target, named] of others) {
		const { table } =
			target === "ProjectParticipant"
				? SEALED_COLUMNS[target]
				: SEALED_TABLES[target];
		// A membership with no choice on it has no record, and is still the person's own.
		const own =
			target === "ProjectParticipant"
				? Prisma.sql` AND NOT ("participantType" = 'user' AND "participantId" = ${userId})`
				: Prisma.empty;
		const found = await db.$queryRaw<{ one: number }[]>`
			SELECT 1 AS "one" FROM ${Prisma.raw(`"${table}"`)}
			WHERE "id" = ANY(${[...named]}::text[])${own} LIMIT 1`;
		if (found.length > 0) throw new ProtectionSwitchError("rows_invalid");
	}
}
