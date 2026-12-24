/** latest-rates.sql.ts on a phone, over the rates it holds. */
import { columnText } from "@retrospend/domain/money-dec";
import { db } from "~/server/db";
import type * as sql from "./latest-rates.sql";

export const selectLatestRates: typeof sql.selectLatestRates = async ({
	currency,
	type,
	onOrBefore,
	after,
	take,
}) => {
	const rows = await db.exchangeRate.findMany({
		where: {
			currency,
			type,
			date: { lte: onOrBefore },
			...(after
				? {
						OR: [
							{ currency: { gt: after.currency } },
							{ currency: after.currency, type: { gt: after.type } },
						],
					}
				: {}),
		},
		orderBy: [{ currency: "asc" }, { type: "asc" }, { date: "desc" }],
		distinct: ["currency", "type"],
		take,
	});
	return rows.map((r) => ({ ...r, rate: columnText(r.rate, 6) }));
};
