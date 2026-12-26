import * as z from "zod";
import { v1 } from "../common/meta";
import { currencyCodeSchema, rateTypeSchema } from "../common/money";
import { cursorQuerySchema, pageOf } from "../common/pagination";
import {
	decimalStringSchema,
	idSchema,
	okSchema,
	timestampSchema,
} from "../core";
import {
	conversionSchema,
	convertDirectionSchema,
	currencySchema,
	currencySpendingSchema,
	dailyRatesSchema,
	exchangeRateSchema,
	historyRangeSchema,
	historyRateSchema,
	rateHistorySchema,
	rateTableSchema,
} from "./schemas";

export * from "./schemas";

const TAG = ["Currencies"];

const currencyParamsSchema = z.object({ currency: currencyCodeSchema });

export const ratesQuerySchema = cursorQuerySchema.extend({
	currency: currencyCodeSchema.optional(),
	type: rateTypeSchema.optional(),
	date: z.iso.date().optional().meta({
		description: "The newest rate on or before this day; default today.",
	}),
});

export const rateHistoryQuerySchema = cursorQuerySchema.extend({
	type: rateTypeSchema.optional(),
	from: z.iso.date().optional(),
	to: z.iso.date().optional(),
});

/** The longest range GET /rates/history serves in one request, in days, both ends counted. */
export const RATE_DAYS_MAX_SPAN = 366;
export const RATE_DAYS_DEFAULT_LIMIT = 1000;
export const RATE_DAYS_MAX_LIMIT = 2000;

const DAY_MS = 86_400_000;

export const rateDaysQuerySchema = z
	.object({
		cursor: cursorQuerySchema.shape.cursor,
		limit: z.coerce
			.number()
			.int()
			.min(1)
			.max(RATE_DAYS_MAX_LIMIT)
			.default(RATE_DAYS_DEFAULT_LIMIT),
		from: z.iso.date().meta({ description: "First day, inclusive." }),
		to: z.iso.date().meta({
			description: `Last day, inclusive; at most ${RATE_DAYS_MAX_SPAN} days from first to last, both counted.`,
		}),
	})
	.refine(
		(q) => {
			const span = (Date.parse(q.to) - Date.parse(q.from)) / DAY_MS;
			return span >= 0 && span + 1 <= RATE_DAYS_MAX_SPAN;
		},
		{
			error: `to must be on or after from, and the range at most ${RATE_DAYS_MAX_SPAN} days, both counted`,
			path: ["to"],
		},
	);

export const rateSeriesQuerySchema = z.object({
	range: historyRangeSchema.default("3M").meta({
		description: "How far back: 1M, 3M, 1Y or ALL (every stored day).",
	}),
});

export const bestRateQuerySchema = z.object({
	date: z.iso.date().optional(),
	type: rateTypeSchema.optional().meta({
		description: "Preferred rate type; used when it exists for that day.",
	}),
});

export const bestRateSchema = z
	.object({
		currency: currencyCodeSchema,
		type: rateTypeSchema,
		date: z.iso.date(),
		unitsPerUsd: decimalStringSchema,
		/** The stored row; null when none is, as for USD, which is 1 by definition. */
		exchangeRateId: idSchema.nullable(),
		/**
		 * False when the currency had no rate on or before the day, so the
		 * earliest later one was used (the web's fallback).
		 */
		onOrBefore: z.boolean(),
	})
	.meta({ id: "BestRate" });

export const rateSyncStatusSchema = z
	.object({
		/** Day of the newest stored rate, null before the first sync. */
		latestRateDate: z.iso.date().nullable(),
		/** When any rate row last changed. */
		lastUpdatedAt: timestampSchema.nullable(),
	})
	.meta({ id: "RateSyncStatus" });

export const convertQuerySchema = z.object({
	amount: z.coerce
		.number()
		.int()
		.min(0)
		.max(Number.MAX_SAFE_INTEGER)
		.meta({ description: "Minor units of the currency converted from." }),
	direction: convertDirectionSchema.meta({
		description:
			"toHome converts the currency into the home currency, fromHome the other way.",
	}),
});

export const currenciesContract = {
	list: v1
		.route({
			method: "GET",
			path: "/currencies",
			operationId: "listCurrencies",
			tags: TAG,
			summary: "Every currency the app knows, with its stored rate types",
		})
		.meta({ scope: "read" })
		.input(
			cursorQuerySchema.extend({ kind: z.enum(["fiat", "crypto"]).optional() }),
		)
		.output(pageOf(currencySchema)),
	listRates: v1
		.route({
			method: "GET",
			path: "/rates",
			operationId: "listRates",
			tags: TAG,
			summary: "The newest rate per currency and type on a day",
		})
		.meta({ scope: "read" })
		.input(ratesQuerySchema)
		.output(pageOf(exchangeRateSchema)),
	rateHistory: v1
		.route({
			method: "GET",
			path: "/rates/{currency}/history",
			operationId: "getRateHistory",
			tags: TAG,
			summary: "The stored rate rows of one currency",
			description:
				"Reads exchange_rate, which keeps the newest row of each rate type and rewrites it in place, so this is the current rates (newest first), not a daily history. Daily rows for every currency: GET /rates/history. A currency's chart: GET /rates/{currency}/series.",
		})
		.meta({ scope: "read" })
		.input(currencyParamsSchema.extend(rateHistoryQuerySchema.shape))
		.output(pageOf(exchangeRateSchema)),
	dailyRates: v1
		.route({
			method: "GET",
			path: "/rates/daily",
			operationId: "getDailyRates",
			tags: TAG,
			summary: "The whole rate table, as stored",
			description:
				"Every exchange_rate row, in one body read in one statement, so a rate the sidecar rewrites in place never shows half old and half new. No date parameter and no pick per type: a device prices with all rows, as the server's figures do. A currency with no row is absent, never a row at 1. USD is 1 by definition: a row for it changes no price, and is here because the rate table and a favorite can name its id. The ETag is a hash of the body; send it as If-None-Match for 304 with no body.",
		})
		.meta({ scope: "read" })
		.output(dailyRatesSchema),
	historyRates: v1
		.route({
			method: "GET",
			path: "/rates/history",
			operationId: "listHistoryRates",
			tags: TAG,
			summary: "Stored rate days for every currency",
			description: `Raw exchange_rate_history rows, oldest first by (date, currency, type), for charts only: a price never reads them. The range is at most ${RATE_DAYS_MAX_SPAN} days; pages default to ${RATE_DAYS_DEFAULT_LIMIT} rows, at most ${RATE_DAYS_MAX_LIMIT}.`,
		})
		.meta({ scope: "read" })
		.input(rateDaysQuerySchema)
		.output(pageOf(historyRateSchema)),
	bestRate: v1
		.route({
			method: "GET",
			path: "/rates/{currency}/best",
			operationId: "getBestRate",
			tags: TAG,
			summary: "The rate the app would use for a currency on a day",
			description:
				"Same selection as saving an expense: the preferred type when it exists, else blue, official, crypto. not_found when the currency has no rates.",
		})
		.meta({ scope: "read" })
		.input(currencyParamsSchema.extend(bestRateQuerySchema.shape))
		.output(bestRateSchema),
	rateTable: v1
		.route({
			method: "GET",
			path: "/rates/table",
			operationId: "getRateTable",
			tags: TAG,
			summary: "Every currency priced in the home currency, per rate type",
			description:
				"What the Currencies screen shows: each price is the stronger currency of the pair in the weaker, with the caller's favorites and the open accounts in a currency with no rate. Nothing is ever priced at 1 for want of a rate.",
		})
		.meta({ scope: "read" })
		.output(rateTableSchema),
	rateSeries: v1
		.route({
			method: "GET",
			path: "/rates/{currency}/series",
			operationId: "getRateSeries",
			tags: TAG,
			summary: "A currency's rate history against the home currency",
			description:
				"One line per rate type, priced like the rate table: the stronger currency of the pair is the one unit, at the same decimal places on every point. Days come from the stored rate history; a side with no rate gives an empty series, never a 1.",
		})
		.meta({ scope: "read" })
		.input(currencyParamsSchema.extend(rateSeriesQuerySchema.shape))
		.output(rateHistorySchema),
	currencySpending: v1
		.route({
			method: "GET",
			path: "/currencies/{currency}/spending",
			operationId: "getCurrencySpending",
			tags: TAG,
			summary: "What the caller spent in one original currency",
			description:
				"All time, from the one spending definition Activity's footer uses. The list of those expenses is GET /expenses with filter=currency=CODE.",
		})
		.meta({ scope: "read" })
		.input(currencyParamsSchema)
		.output(currencySpendingSchema),
	convert: v1
		.route({
			method: "GET",
			path: "/rates/{currency}/convert",
			operationId: "convertAmount",
			tags: TAG,
			summary: "Convert an amount at every rate type of a currency",
			description:
				"To or from the home currency, rounded half to even to the target's minor unit. No results when either side has no rate.",
		})
		.meta({ scope: "read" })
		.input(currencyParamsSchema.extend(convertQuerySchema.shape))
		.output(conversionSchema),
	syncStatus: v1
		.route({
			method: "GET",
			path: "/rates/sync-status",
			operationId: "getRateSyncStatus",
			tags: TAG,
			summary: "How fresh the stored rates are",
		})
		.meta({ scope: "read" })
		.output(rateSyncStatusSchema),
	sync: v1
		.route({
			method: "POST",
			path: "/rates/sync",
			operationId: "syncRates",
			tags: TAG,
			summary: "Ask the worker to fetch rates now (admins)",
			successStatus: 202,
		})
		.meta({ scope: "admin", event: "rates.sync_requested" })
		.output(okSchema),
};
