-- Files that must be deleted, kept until they are (e2ee-plan-2026-12-24 part 6).
--
-- Turning Advanced protection on deletes uploaded account pictures and finished
-- exports, which hold what the vault now seals. A file cannot be deleted in the
-- transaction, and a crash or a failed delete right after it would leave it on
-- disk for good. So the commit writes the paths here, and a row goes only when
-- its file is gone: right after the commit, else by the hourly sweep. Turning
-- protection off uploads the pictures again before its commit and lists them
-- here first, due in an hour; the commit takes them off the list, so a turn-off
-- that never commits leaves no picture behind.
--
-- "store" is 'upload' (UPLOAD_DIR) or 'export' (EXPORT_DIR). No owner column:
-- a row must outlive the account. Row-level security is on with no policy and
-- the app role has no grant: only the owner connection reads or writes it.
--
-- And an index on "budget_movement"."sourceExpenseId", which names an expense
-- with ON DELETE SET NULL and had none: every deleted expense read every
-- movement on the server, so turning protection on took 38 seconds for 10,000
-- expenses beside 20,000 movements of other people.
--
-- Additive and idempotent. Rollback:
-- prisma/rollback/20261224300000_pending_file.sql.

CREATE TABLE IF NOT EXISTS "pending_file" (
  "id"    TEXT         NOT NULL,
  "store" TEXT         NOT NULL,
  "path"  TEXT         NOT NULL,
  "dueAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "pending_file_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "pending_file_store_check" CHECK ("store" IN ('upload', 'export'))
);
CREATE INDEX IF NOT EXISTS "pending_file_dueAt_idx" ON "pending_file"("dueAt");
ALTER TABLE "pending_file" ENABLE ROW LEVEL SECURITY;

CREATE INDEX IF NOT EXISTS "budget_movement_sourceExpenseId_idx"
  ON "budget_movement"("sourceExpenseId");
