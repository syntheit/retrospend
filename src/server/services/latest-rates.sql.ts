/** The newest stored rate of each currency and type, in one query. latest-rates.device.ts is the twin. */
import { db as globalDb } from "~/server/db";
import { Prisma } from "~prisma";

export type RateRow = {
	id: string;
	currency: string;
	type: string;
	date: Date;
	rate: string;
	createdAt: Date;
	updatedAt: Date;
};

export interface LatestRatesFilter {
	currency?: string;
	type?: string;
	onOrBefore?: Date;
	after?: { currency: string; type: string } | null;
	take: number;
}

/**
 * The newest rate per (currency, type) on or before `onOrBefore` (all
 * dates when absent), sorted by currency then type, starting after `after`.
 */
export function selectLatestRates(
	filter: LatestRatesFilter,
): Promise<RateRow[]> {
	const where = [
		filter.currency ? Prisma.sql`"currency" = ${filter.currency}` : null,
		filter.type ? Prisma.sql`"type" = ${filter.type}` : null,
		filter.onOrBefore ? Prisma.sql`"date" <= ${filter.onOrBefore}` : null,
	].filter((c): c is Prisma.Sql => c !== null);
	const after = filter.after
		? Prisma.sql`WHERE ("currency", "type") > (${filter.after.currency}, ${filter.after.type})`
		: Prisma.empty;
	// exchange_rate is global data with no owner and no RLS. Raw SQL cannot run
	// as a user outside a transaction, so this reads on the global client
	// explicitly instead of the caller's scoped one.
	return globalDb.$queryRaw<RateRow[]>`
		SELECT * FROM (
			SELECT DISTINCT ON ("currency", "type")
				"id", "currency", "type", "date", "rate"::text AS "rate",
				"createdAt", "updatedAt"
			FROM "exchange_rate"
			${where.length > 0 ? Prisma.sql`WHERE ${Prisma.join(where, " AND ")}` : Prisma.empty}
			ORDER BY "currency", "type", "date" DESC
		) latest
		${after}
		ORDER BY "currency", "type"
		LIMIT ${filter.take}`;
}
