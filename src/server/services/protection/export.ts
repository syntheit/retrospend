/**
 * The export a phone seals from (e2ee-plan-2026-12-24 part 6): the account's
 * sealed-class rows, page by page. It needs no snapshot over the pages: the
 * commit compares a digest of every row, so a row that changed while the phone
 * paged is refused there, never lost.
 */
import type {
	ProtectionRowsDto,
	ProtectionRowsQuery,
} from "@retrospend/api-contract";
import { RECORD_MODELS } from "@retrospend/api-contract/protection-inventory";
import type { WireRecord } from "@retrospend/api-contract/protection-rows";
import * as z from "zod";
import { db, type db as globalDb } from "~/server/db";
import { userTransaction } from "~/server/db-tx";
import { decodeCursor, encodeCursor } from "../api-v1/cursor";
import { keyOf, ownerOf, readRecords } from "./records";
import { refuseWaitingImport } from "./waiting-import";

/** A page stops after about this much JSON (always at least one row). */
export const MAX_PAGE_CHARS = 4 * 1024 * 1024;

const cursorSchema = z.strictObject({
	m: z.enum(RECORD_MODELS),
	k: z.array(z.string().min(1)).min(1).max(2),
});

export async function exportRows(
	userDb: typeof globalDb,
	userId: string,
	query: ProtectionRowsQuery,
	maxChars = MAX_PAGE_CHARS,
): Promise<ProtectionRowsDto> {
	const from = decodeCursor(query.cursor, cursorSchema);
	const owner = await ownerOf(db, userId);
	return userTransaction(userDb, userId, async (tx) => {
		// Before anything is sealed; the commit asks again.
		if (!from) await refuseWaitingImport(tx, userId);
		const rows: WireRecord[] = [];
		let chars = 0;
		const start = from ? RECORD_MODELS.indexOf(from.m) : 0;
		for (const model of RECORD_MODELS.slice(start)) {
			// One more than fits says whether another page follows.
			const room = query.limit - rows.length;
			const found = await readRecords(tx, model, owner, {
				...(from?.m === model && { after: from.k }),
				take: room + 1,
			});
			for (const [i, record] of found.entries()) {
				chars += JSON.stringify(record).length;
				if (i === room || (chars > maxChars && rows.length > 0)) {
					const last = rows[rows.length - 1] as WireRecord;
					return {
						rows,
						nextCursor: encodeCursor({ m: last.table, k: keyOf(last) }),
					};
				}
				rows.push(record);
			}
		}
		return { rows, nextCursor: null };
	});
}
