-- Rollback of 20261227100000_left_projects. An older image does not read the
-- column, so it can also stay. What it held is lost: a finished month that is
-- still open then closes with the project counted by category.
-- Idempotent.
ALTER TABLE "budget_book" DROP COLUMN IF EXISTS "leftProjects";

DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261227100000_left_projects';
