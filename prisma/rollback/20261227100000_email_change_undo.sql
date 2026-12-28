-- Rollback for migration 20261227100000_email_change_undo. Not a migration:
-- Prisma never runs this file. Run it by hand, as the role that owns the
-- tables, before starting the older image:
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f prisma/rollback/20261227100000_email_change_undo.sql
--
-- Look first: each row is a person whose old mailbox can still bring their
-- address back (SELECT count(*) FROM "email_change_undo" WHERE "expiresAt" > now()).
-- Their links stop working. Starting this release again applies the migration
-- again. Checked by src/server/services/email-change-undo-migration.pg.test.ts.
-- Idempotent: running it twice changes nothing more.
DROP TABLE IF EXISTS "email_change_undo";
DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261227100000_email_change_undo';
