import * as z from "zod";
import { v1 } from "../common/meta";
import {
	currencyCodeSchema,
	moneySchema,
	rateTypeSchema,
} from "../common/money";
import { decimalStringSchema, idSchema, timestampSchema } from "../core";
import { SHARED_ROW_MODELS } from "../protection/shared-rows";
import { syncBudgetSchema } from "./budget-block";
import { SYNC_TAG } from "./route";

/**
 * Snapshots for the app's local copy: small tables a device reads
 * whole instead of as a delta. A snapshot has no cursor, no tombstones and no
 * 410: the body is the table as of one read, and the next pull replaces it.
 * What a device cannot get from the row routes lives here: the caller's
 * participations in shared expenses, the shared money totals computed on the
 * server, and the user's settings as the figures read them.
 */

/**
 * One of the caller's participations in a shared expense, with the fields of
 * its expense that the spending figures read and nothing else: no description,
 * no payer, no other participant and no project name.
 */
export const syncShareSchema = z
	.object({
		id: idSchema.meta({ description: "The participation." }),
		expenseId: idSchema,
		shareAmount: decimalStringSchema.meta({
			description:
				"The caller's share, in `currency`. Negative on a correction entry.",
		}),
		verificationStatus: z.enum([
			"PENDING",
			"ACCEPTED",
			"REJECTED",
			"AUTO_ACCEPTED",
		]),
		currency: z.string(),
		date: timestampSchema,
		projectId: idSchema.nullable(),
		exchangeRate: decimalStringSchema.nullable().meta({
			description:
				"Units of `currency` per USD, captured when the expense was saved; null when none was.",
		}),
		expenseCategoryId: idSchema.nullable().meta({
			description:
				"The expense's category when it is the caller's own, else null: a category belongs to whoever created the expense.",
		}),
	})
	.meta({ id: "SyncShare" });

export type SyncShareDto = z.infer<typeof syncShareSchema>;

export const syncOwedSchema = z
	.union([
		z.object({
			owedToYou: moneySchema,
			youOwe: moneySchema,
		}),
		z.object({
			missingRates: z.array(currencyCodeSchema).meta({
				description:
					"Currencies someone owes in that have no rate to the home currency, so the totals cannot be read.",
			}),
		}),
	])
	.meta({
		id: "SyncOwed",
		description:
			"Owed to you and You owe in the home currency, never netted, or the currencies that keep them out. The same reading the figures give.",
	});

export type SyncOwedDto = z.infer<typeof syncOwedSchema>;

export const syncSharesSchema = z
	.object({
		items: z.array(syncShareSchema),
		owed: syncOwedSchema,
		budget: syncBudgetSchema.optional().meta({
			description:
				"Only with `budget=1`: what a device needs to read the budget figures, from the same snapshot as `items` and `owed`.",
		}),
	})
	.meta({ id: "SyncShares" });

export type SyncSharesDto = z.infer<typeof syncSharesSchema>;

export const syncSharesQuerySchema = z.object({
	budget: z.literal("1").optional().meta({
		description:
			"Pass `1` to include the `budget` block. Omitted, the response is what it always was.",
	}),
});

export type SyncSharesQuery = z.infer<typeof syncSharesQuerySchema>;

export const syncSettingsSchema = z
	.object({
		homeCurrency: currencyCodeSchema,
		timeZone: z.string().meta({
			description:
				"The zone the server reads the caller's days in: the stored zone when it is one the server supports, else the server default. Never null.",
		}),
		startDay: z.int().min(1).max(28).meta({
			description: "First day of the fiscal month.",
		}),
		hiddenProjectIds: z.array(idSchema).meta({
			description: "Projects the caller hides from reports.",
		}),
		defaultRateTypes: z.record(z.string(), rateTypeSchema).meta({
			description:
				'The preferred rate type per home currency ({"ARS": "blue"}); empty when none is set.',
		}),
	})
	.meta({ id: "SyncSettings" });

export type SyncSettingsDto = z.infer<typeof syncSettingsSchema>;

/**
 * One shared row, whole. The columns are the protection inventory's
 * (protection/shared-rows.ts), not this schema's, so the document stays small
 * and a new column needs no new version.
 */
export const syncSharedRowSchema = z
	.object({
		table: z.enum(SHARED_ROW_MODELS),
		row: z.record(z.string(), z.unknown()).meta({
			description:
				"The row's columns: decimals as text, times as ISO instants in UTC. A column you may not see is null or left out.",
		}),
	})
	.meta({ id: "SyncSharedRow" });

export const syncSharedRowsSchema = z
	.object({ rows: z.array(syncSharedRowSchema) })
	.meta({ id: "SyncSharedRows" });

export type SyncSharedRowsDto = z.infer<typeof syncSharedRowsSchema>;

/** The note every snapshot shares: what makes it differ from the row routes. */
const SNAPSHOT_DESCRIPTION =
	"A snapshot, not a delta: the whole table as of one read, with no cursor and no tombstones, so it never answers 410. Pull it again to replace the last copy. Needs the `sync` session scope: the web app's own cookie session and a session signed in by a client that identifies as the mobile app have it, an API key, personal token or device session never does. It reaches only the caller's own data.";

export const syncSnapshotsContract = {
	shares: v1
		.route({
			method: "GET",
			path: "/sync/shares",
			operationId: "syncShares",
			tags: SYNC_TAG,
			summary: "The caller's participations in shared expenses",
			description: `Every participation of the caller in a shared expense, whatever its status and project (a rejected share and one in a hidden project are rows too; the device applies the spending rules), plus Owed to you and You owe from the same read. The owed totals are priced at the rates of the moment of the read. With \`budget=1\` the response also carries a \`budget\` field: the server's answer for the splits of the caller's personal budget and the values it froze for the caller's own expenses, from the same database snapshot, so a device can read the budget figures as the server does. Asking for it makes the server read the budget the way a page would first, which freezes the values a first read keeps. The field is null without a budget the device can read, and \`{ unavailable: true }\` when it could not be made; the shares and owed totals are returned either way. ${SNAPSHOT_DESCRIPTION}`,
		})
		.meta({ scope: "sync", snapshot: true })
		.input(syncSharesQuerySchema)
		.output(syncSharesSchema),
	sharedRows: v1
		.route({
			method: "GET",
			path: "/sync/shared-rows",
			operationId: "syncSharedRows",
			tags: SYNC_TAG,
			summary: "The shared rows the caller's figures read, whole",
			description: `Every shared expense the caller paid, added or has a share of, with its shares; their payments; the projects they made or are in, with members and billing periods; correction requests; the people those rows name; and the caller's own settings. A phone with Advanced protection on computes owed, its own shares and its budget from them. Contact details, guest links and every link to a category or an envelope are null, the caller's own included. Send the \`ETag\` of the last answer as \`If-None-Match\` to get 304 when nothing changed. ${SNAPSHOT_DESCRIPTION}`,
		})
		.meta({ scope: "sync", snapshot: true })
		.output(syncSharedRowsSchema),
	settings: v1
		.route({
			method: "GET",
			path: "/sync/settings",
			operationId: "syncSettings",
			tags: SYNC_TAG,
			summary: "The settings the figures read",
			description: `The caller's home currency, the zone their days are read in, the fiscal month start day, the projects hidden from reports and the preferred rate types, as the server's figures read them. ${SNAPSHOT_DESCRIPTION}`,
		})
		.meta({ scope: "sync", snapshot: true })
		.output(syncSettingsSchema),
};
