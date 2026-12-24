/**
 * The Activity page of keys. A text search has two paths, picked once per
 * request (index.ts). Before the field encryption epoch it is one more WHERE
 * part in the SQL (query-parts.ts), over every row. After it the text may be
 * ciphertext, so search-scan.ts matches it in the app layer first, the keys
 * arrive as `KeyQuery.matched`, and this file only cuts the page from them.
 */
import type { Prisma } from "~prisma";
import { countRows, selectKeys } from "./keys.sql";
import type { KeyQuery, RowKey } from "./query-parts";
import { byKeyDesc, type CursorKey } from "./search";

export type { KeyQuery, ListBounds, RowKey } from "./query-parts";

type Db = Prisma.TransactionClient;

/** One page of row keys after `after`, newest first (by date, then by when it was added). */
export async function pageKeys(
	db: Db,
	k: KeyQuery,
	after: CursorKey | null,
	take: number,
): Promise<RowKey[]> {
	if (!k.matched) return selectKeys(db, k, after, take);
	return k.matched
		.filter((row) => !after || byKeyDesc(row, after) > 0)
		.slice(0, take);
}

/** How many rows the filter matches across every page. */
export async function countKeys(db: Db, k: KeyQuery): Promise<number> {
	return k.matched ? k.matched.length : countRows(db, k);
}
