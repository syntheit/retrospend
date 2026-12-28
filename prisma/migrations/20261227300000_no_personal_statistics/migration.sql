-- Postgres keeps no samples of what people type, of their amounts, or of their JSON.
--
-- ANALYZE copies real values of every column into pg_statistic for the query
-- planner: titles, names and amounts, readable with plain SQL (pg_stats). They
-- stayed there when an account turned Advanced protection on and its rows were
-- deleted, and running ANALYZE again does not always help: on a table that is
-- empty now, which is what a server with one person has, it changes nothing.
--
-- 1. The columns below keep no statistics from here on, and the ones they have
--    go. In the tables a turn-on empties (SEALED_TABLES, DROPPED_TABLES) that is
--    every column but ids, dates, flags, enums and the ones a test names as
--    harmless; elsewhere every free text (FIELD_MAP), a person's income and
--    default accounts, and notices. Amounts of shared rows are sampled still:
--    those rows stay on the server, as they are.
--    src/test/migrations/no-personal-statistics.pg.test.ts asks the catalog, so
--    a new column fails it until a migration turns its statistics off.
--    Setting the target to 0 only stops new samples. Giving a column the type it
--    has already is what makes Postgres drop the old ones; it rewrites no row
--    and no plain index, and holds the table for a moment.
--    What the planner loses: nothing it used. Text is searched with ILIKE on
--    both sides open or compared for a person's own rows, which are found by
--    "userId" and "date"; amounts and JSON lead no query. It now assumes a fixed
--    share of the rows for a condition on one of these columns.
-- 2. "pending_statistics": one row for each turn-on whose ANALYZE has not run
--    yet. The other columns (dates, currencies, ids) still have statistics, and
--    the commit cannot refresh them itself. A row goes when every table was
--    analyzed: right after the commit, else by the hourly sweep. It names no
--    account. Row-level security is on with no policy and the app role has no
--    grant: only the owner connection reads or writes it.
--
-- Additive and idempotent. Rollback:
-- prisma/rollback/20261227300000_no_personal_statistics.sql.

DO $$
DECLARE
  t RECORD;
BEGIN
  FOR t IN
    SELECT c.relname AS tbl,
           string_agg(format(
             'ALTER COLUMN %I TYPE %s, ALTER COLUMN %I SET STATISTICS 0',
             a.attname, format_type(a.atttypid, a.atttypmod), a.attname
           ), ', ' ORDER BY a.attnum) AS actions
    FROM (VALUES
      ('account_leg', ARRAY['amount', 'homeAmount', 'countedUnits']),
      ('api_event', ARRAY['payload']),
      ('apikey', ARRAY['name']),
      ('asset_account', ARRAY['name', 'balance', 'exchangeRate', 'interestRate', 'minimumPayment', 'countedUnits', 'iconValue']),
      ('asset_history', ARRAY['balance']),
      ('asset_snapshot', ARRAY['balance', 'balanceInUSD']),
      ('billing_period', ARRAY['label']),
      ('budget', ARRAY['amount', 'rolloverAmount']),
      ('budget_book', ARRAY['name', 'styleUndo', 'legacyHiddenIds', 'leftProjects']),
      ('budget_draft', ARRAY['lines', 'moves', 'expectedIn', 'pretend']),
      ('budget_movement', ARRAY['note', 'amount']),
      ('budget_row_value', ARRAY['key', 'minor']),
      ('category', ARRAY['name', 'icon', 'nameIndex']),
      ('envelope', ARRAY['name', 'targetAmount', 'targetMonthlyAmount', 'limitUndo', 'icon']),
      ('envelope_change', ARRAY['previousName', 'before']),
      ('envelope_group', ARRAY['name', 'targetValue']),
      ('error_report', ARRAY['message', 'stack']),
      ('expense', ARRAY['title', 'description', 'location', 'amount', 'amountInUSD', 'exchangeRate', 'homeRate', 'homeAmount', 'importFingerprint']),
      ('export_job', ARRAY['fileName', 'params', 'storagePath', 'error']),
      ('feedback', ARRAY['message', 'adminNote']),
      ('fix_request', ARRAY['message', 'reply']),
      ('guest_session', ARRAY['name', 'email']),
      ('idempotency_key', ARRAY['responseBody', 'key', 'requestHash']),
      ('import_job', ARRAY['fileName', 'fileData', 'errorMessage', 'transactions', 'warnings', 'statusMessage']),
      ('income_rule', ARRAY['name', 'matchTitle', 'value', 'matchValue']),
      ('income_rule_run', ARRAY['record', 'fingerprint']),
      ('month_close', ARRAY['summary', 'checkpoint', 'recalc']),
      ('needs_you_snooze', ARRAY['itemId']),
      ('notification', ARRAY['title', 'body', 'data']),
      ('payment', ARRAY['note', 'paymentMethod']),
      ('payment_method', ARRAY['label', 'identifier']),
      ('payoff_plan', ARRAY['extraMonthly', 'customOrder', 'undo']),
      ('project', ARRAY['name', 'description']),
      ('protection_restore_row', ARRAY['rowText', 'recordKey']),
      ('push_delivery', ARRAY['payload', 'dedupeKey', 'lastError']),
      ('push_device', ARRAY['deviceName']),
      ('recurring_template', ARRAY['name', 'paymentSource', 'websiteUrl', 'amount']),
      ('settlement', ARRAY['note', 'paymentMethod', 'rejectedReason']),
      ('shadow_profile', ARRAY['name', 'email', 'phone']),
      ('shared_transaction', ARRAY['description', 'notes', 'receiptUrl']),
      ('split_participant', ARRAY['rejectionReason']),
      ('transfer', ARRAY['note', 'fromAmount', 'toAmount', 'countedFromUnits', 'countedToUnits']),
      ('undo_stash_category', ARRAY['categoryId']),
      ('user', ARRAY['name', 'monthlyIncome', 'defaultAccounts']),
      ('user_page_setting', ARRAY['settings']),
      ('wealth_transfer', ARRAY['note', 'amount']),
      ('webhook', ARRAY['name', 'url']),
      ('webhook_delivery', ARRAY['lastError'])
    ) AS v(tbl, cols)
    JOIN pg_class c ON c.relname = v.tbl AND c.relnamespace = 'public'::regnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = ANY(v.cols)
    -- Not set yet: Postgres 17 says NULL where older versions say -1.
    WHERE COALESCE(a.attstattarget, -1) <> 0
    GROUP BY c.relname
    ORDER BY c.relname
  LOOP
    EXECUTE format('ALTER TABLE %I %s', t.tbl, t.actions);
  END LOOP;
END $$;

CREATE TABLE IF NOT EXISTS "pending_statistics" (
  "id"        TEXT         NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "pending_statistics_pkey" PRIMARY KEY ("id")
);
ALTER TABLE "pending_statistics" ENABLE ROW LEVEL SECURITY;
