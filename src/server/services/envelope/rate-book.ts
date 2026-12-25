/**
 * The rate book of the server's loader. The book itself (lookups, nearest-rate
 * rule) is pure and lives in @retrospend/domain/envelope/rate-book; the query
 * for its rows is rate-rows.sql.ts, and rate-book.pg.test.ts holds that query
 * and the domain's selectRateRows to the same rows.
 */
import type { EngineInput } from "@retrospend/domain/envelope/engine";
import {
	RateBook,
	type RateBookParams,
} from "@retrospend/domain/envelope/rate-book";
import {
	rateTypeForMonth,
	type ValuationContext,
} from "@retrospend/domain/envelope/valuation";
import type { Prisma } from "~prisma";
import { loadRateRows } from "./rate-rows.sql";

type Tx = Prisma.TransactionClient;

export async function loadRateBook(
	tx: Tx,
	p: RateBookParams,
): Promise<RateBook> {
	return RateBook.fromRows(await loadRateRows(tx, p), p);
}

/**
 * The rate type the book values money at today: its current month's period
 * (`valuation.defaultRateType` is only for months before the first one).
 */
export function currentRateType(loaded: {
	input: Pick<EngineInput, "currentMonth">;
	valuation: Pick<ValuationContext, "periods" | "defaultRateType">;
}): string {
	return rateTypeForMonth(loaded.input.currentMonth, loaded.valuation);
}
