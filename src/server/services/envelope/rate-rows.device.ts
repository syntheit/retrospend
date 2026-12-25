/** rate-rows.sql.ts on a phone: the domain's `selectRateRows` over the held rates. */
import {
	rateBookCurrencies,
	selectRateRows,
} from "@retrospend/domain/envelope/rate-book";
import { dec } from "@retrospend/domain/precise-decimal";
import type * as sql from "./rate-rows.sql";

export const loadRateRows: typeof sql.loadRateRows = async (tx, p) => {
	const rows = await tx.exchangeRate.findMany({
		where: { currency: { in: rateBookCurrencies(p) } },
		select: { currency: true, type: true, rate: true, date: true },
	});
	return selectRateRows(
		rows.map((r) => ({
			currency: r.currency,
			type: r.type,
			rate: dec(r.rate).toFixed(),
			date: r.date.toISOString().slice(0, 10),
			at: r.date.toISOString(),
		})),
		p,
	);
};
