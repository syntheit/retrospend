/** Rows are open text here, so the twin's own read does the matching. */
import type {
	KeyQuery,
	RowKey,
} from "~/server/services/expense-list/query-parts";
import {
	byKeyDesc,
	type CursorKey,
} from "~/server/services/expense-list/search";
import type { Prisma } from "~prisma";
import { allKeys } from "../../../device-db/src/expense-list-query";

type Db = Prisma.TransactionClient;

export async function scanKeys(
	db: Db,
	k: KeyQuery,
	{ after }: { after: CursorKey | null },
): Promise<RowKey[]> {
	const keys = await allKeys(db, k);
	return after ? keys.filter((row) => byKeyDesc(row, after) > 0) : keys;
}

export const scanAny = async (db: Db, k: KeyQuery): Promise<boolean> =>
	(await allKeys(db, k)).length > 0;
