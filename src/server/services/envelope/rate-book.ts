/**
 * The rate book of the server's loader. The book itself (lookups, nearest-rate
 * rule) is pure and lives in @retrospend/domain/envelope/rate-book; the query
 * for its rows is rate-rows.sql.ts, and rate-book.pg.test.ts holds that query
 * and the domain's selectRateRows to the same rows.
 */
import {
	RateBook,
	type RateBookParams,
} from "@retrospend/domain/envelope/rate-book";
import type { Prisma } from "~prisma";
import { loadRateRows } from "./rate-rows.sql";

type Tx = Prisma.TransactionClient;

export async function loadRateBook(
	tx: Tx,
	p: RateBookParams,
): Promise<RateBook> {
	return RateBook.fromRows(await loadRateRows(tx, p), p);
}
