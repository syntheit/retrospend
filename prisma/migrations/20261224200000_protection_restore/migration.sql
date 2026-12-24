-- What turning Advanced protection off needs from the database
-- (e2ee-plan-2026-12-24 part 6, P41 and P55).
--
-- 1. "protection_restore_row": the plain rows a phone sends back, held until the
--    one commit that writes them into their own tables. One row per restored
--    row; "rowText" is its JSON, sealed at rest like any user text (FIELD_MAP),
--    "recordKey" its table and primary key, so sending a row again replaces it.
--    Rows go at the commit, at an abort, or when "expiresAt" passes (the hourly
--    sweep), so an abandoned turn-off leaves no plain copy.
--    Row-level security is ENABLE, not FORCE: the commit and the sweep run on
--    the owner connection. The app role reads, adds and removes the caller's
--    own rows and never changes one.
-- 2. Nine foreign keys become DEFERRABLE, still checked at once by default. The
--    commit defers them (SET CONSTRAINTS ALL DEFERRED), because its rows name
--    each other in circles: a book its default envelope, a group its main
--    envelope, an envelope the one it sweeps to, a movement the one it undoes,
--    an expense its parent and its envelope. An account's legs are written
--    before the account on purpose: the trigger that moves a balance with a leg
--    then finds no account to move, and the balances, counted units and
--    versions stay exactly the ones restored. Nothing else changes: a delete's
--    CASCADE and SET NULL are never deferred.
--
-- Additive and idempotent. Rollback:
-- prisma/rollback/20261224200000_protection_restore.sql.

CREATE TABLE IF NOT EXISTS "protection_restore_row" (
  "id"        TEXT         NOT NULL,
  "userId"    TEXT         NOT NULL,
  "recordKey" TEXT         NOT NULL,
  "rowText"   TEXT         NOT NULL,
  "expiresAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "protection_restore_row_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "protection_restore_row_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS "protection_restore_row_userId_recordKey_key"
  ON "protection_restore_row"("userId", "recordKey");
CREATE INDEX IF NOT EXISTS "protection_restore_row_expiresAt_idx"
  ON "protection_restore_row"("expiresAt");

ALTER TABLE "protection_restore_row" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS protection_restore_row_own ON "protection_restore_row";
CREATE POLICY protection_restore_row_own ON "protection_restore_row"
  AS PERMISSIVE FOR ALL TO retrospend_app
  USING ("userId" = current_setting('app.current_user_id', TRUE))
  WITH CHECK ("userId" = current_setting('app.current_user_id', TRUE));

GRANT SELECT, INSERT, DELETE ON "protection_restore_row" TO retrospend_app;

ALTER TABLE "account_leg" ALTER CONSTRAINT "account_leg_accountId_fkey" DEFERRABLE INITIALLY IMMEDIATE;
ALTER TABLE "account_leg" ALTER CONSTRAINT "account_leg_expenseId_fkey" DEFERRABLE INITIALLY IMMEDIATE;
ALTER TABLE "account_leg" ALTER CONSTRAINT "account_leg_transferId_fkey" DEFERRABLE INITIALLY IMMEDIATE;
ALTER TABLE "expense" ALTER CONSTRAINT "expense_parentId_fkey" DEFERRABLE INITIALLY IMMEDIATE;
ALTER TABLE "expense" ALTER CONSTRAINT "expense_budgetEnvelopeId_fkey" DEFERRABLE INITIALLY IMMEDIATE;
ALTER TABLE "budget_book" ALTER CONSTRAINT "budget_book_defaultEnvelopeId_id_fkey" DEFERRABLE INITIALLY IMMEDIATE;
ALTER TABLE "envelope_group" ALTER CONSTRAINT "envelope_group_mainEnvelopeId_fkey" DEFERRABLE INITIALLY IMMEDIATE;
ALTER TABLE "envelope" ALTER CONSTRAINT "envelope_leftoverSweepToId_bookId_fkey" DEFERRABLE INITIALLY IMMEDIATE;
ALTER TABLE "budget_movement" ALTER CONSTRAINT "budget_movement_revertsId_bookId_fkey" DEFERRABLE INITIALLY IMMEDIATE;
