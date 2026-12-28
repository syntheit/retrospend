-- Rollback for migration 20261227200000_email_change_undo_held. Not a
-- migration: Prisma never runs this file. Run it by hand, as the role that owns
-- the tables, before starting the older image, and before the rollback of
-- 20261227100000_email_change_undo:
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f prisma/rollback/20261227200000_email_change_undo_held.sql
--
-- The older image holds every address in the table, proven or not. Checked by
-- src/server/services/email-change-undo-migration.pg.test.ts. Idempotent.
ALTER TABLE IF EXISTS "email_change_undo" DROP COLUMN IF EXISTS "held";
DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261227200000_email_change_undo_held';
