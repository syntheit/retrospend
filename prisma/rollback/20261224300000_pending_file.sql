-- Rollback of 20261224300000_pending_file. Look first: a row names a file that
-- was to be deleted and still exists (SELECT "store", "path" FROM "pending_file"),
-- and nothing deletes it once the table is gone. Idempotent.
DROP TABLE IF EXISTS "pending_file";
DROP INDEX IF EXISTS "budget_movement_sourceExpenseId_idx";
-- Without the record the next start applies the migration again.
DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261224300000_pending_file';
