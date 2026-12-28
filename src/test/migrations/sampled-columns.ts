/** Which columns of a person's own rows Postgres may keep samples of (20261227300000_no_personal_statistics), for the tests that ask the catalog. */
import { SEALED_TABLES } from "@retrospend/api-contract/protection-inventory";
import { DROPPED_TABLES } from "@retrospend/api-contract/protection-inventory-plain";
import { adminDb } from "~/test/pg-harness";

/** The tables a turn-on empties of a person's rows. */
export const PERSONAL_TABLES = [
	...Object.values(SEALED_TABLES),
	...Object.values(DROPPED_TABLES),
].map(({ table }) => table);

/** Columns of those tables that may be sampled, and why. Never what somebody typed, never an amount. */
const HARMLESS: Readonly<Record<string, readonly string[]>> = {
	"an id, of a row or of who wrote it": [
		"api_event.actorUserId",
		"api_event.entityId",
		"api_event.sourceEventId",
		"budget_book.legacyMigrationRunId",
		"budget_draft.supersedesId",
		"budget_draft.fundedBatchId",
		"budget_draft.createdById",
		"budget_movement.batchId",
		"budget_movement.ruleId",
		"budget_movement.actorUserId",
		"envelope_change.envelopeId",
		"envelope_change.actorUserId",
		"expense.planBatchId",
		"income_rule_run.batchId",
		"push_delivery.userId",
		"undo_stash_category.categoryOwnerId",
		"wealth_transfer.actorUserId",
		"webhook_delivery.userId",
	],
	"a currency code": [
		"account_leg.currency",
		"account_leg.homeCurrency",
		"asset_account.currency",
		"asset_snapshot.currency",
		"budget.currency",
		"budget_book.currency",
		"envelope.targetCurrency",
		"expense.currency",
		"expense.homeCurrency",
		"recurring_template.currency",
		"transfer.fromCurrency",
		"transfer.toCurrency",
	],
	"a kind of rate, of event or of file, from a fixed list": [
		"api_event.type",
		"api_event.entityType",
		"asset_account.exchangeRateType",
		"asset_rate_type.type",
		"asset_rate_type.previousType",
		"asset_snapshot.exchangeRateType",
		"book_period.rateType",
		"expense.pricingSource",
		"expense.rateType",
		"export_job.kind",
		"export_job.contentType",
		"import_job.fileType",
		"push_delivery.channel",
		"push_delivery.eventType",
		"transfer.referenceRateType",
		"webhook_delivery.eventType",
	],
	"a month, a day of one or a time zone": [
		"asset_account.dueDate",
		"book_period.fromMonth",
		"book_period.startDay",
		"budget_book.dirtyFromMonth",
		"budget_book.monthStartDay",
		"budget_book.planFundFrom",
		"budget_book.startMonth",
		"budget_book.timeZone",
		"budget_book.weekStartDay",
		"budget_dirty.fromMonth",
		"budget_draft.month",
		"budget_movement.month",
		"envelope.targetStartMonth",
		"export_job.timeZone",
		"month_close.month",
		"recurring_template.anchorDay",
	],
	"a count, a size, a status, a version or a place in a list": [
		"api_event.seq",
		"api_event.txid",
		"asset_account.version",
		"category.version",
		"envelope.sortOrder",
		"envelope.version",
		"envelope_group.sortOrder",
		"exchange_rate_favorite.order",
		"export_job.sizeBytes",
		"idempotency_key.status",
		"import_job.fileSize",
		"import_job.importedCount",
		"import_job.progressPercent",
		"import_job.skippedDuplicates",
		"import_job.totalTransactions",
		"income_rule.sortOrder",
		"month_close.ackRevision",
		"month_close.lateEntries",
		"month_close.revision",
		"push_delivery.attempts",
		"push_delivery.lastStatusCode",
		"webhook_delivery.attempts",
		"webhook_delivery.lastStatusCode",
	],
};
export const NAMED = Object.values(HARMLESS).flat();

export interface Column {
	table: string;
	/** `table.column`. */
	name: string;
	column: string;
	type: string;
	notNull: boolean;
	/** The first name of an enum. */
	label: string | null;
	sampled: boolean;
	/** A date, a flag, an enum, or an id: a key's column that is named like one. */
	plain: boolean;
}

/** Every column of the database. */
export const allColumns = () =>
	adminDb.$queryRaw<Column[]>`
		SELECT c.relname::text AS "table", c.relname || '.' || a.attname AS "name",
		       a.attname::text AS "column", format_type(a.atttypid, a.atttypmod) AS "type",
		       a.attnotnull AS "notNull",
		       (SELECT min(e.enumlabel)::text FROM pg_enum e WHERE e.enumtypid = ty.oid) AS "label",
		       COALESCE(a.attstattarget, -1) <> 0 AS "sampled",
		       ty.typtype = 'e' OR ty.typname IN ('bool', 'date', 'timestamp', 'timestamptz')
		         OR ((a.attname = 'id' OR a.attname ~ 'Id$') AND EXISTS (
		           SELECT 1 FROM pg_constraint k WHERE k.conrelid = c.oid
		             AND k.contype IN ('p', 'f') AND a.attnum = ANY(k.conkey))) AS "plain"
		FROM pg_attribute a
		JOIN pg_class c ON c.oid = a.attrelid JOIN pg_type ty ON ty.oid = a.atttypid
		WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
		  AND a.attnum > 0 AND NOT a.attisdropped`;
