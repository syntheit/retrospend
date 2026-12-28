-- Rollback of 20261227200000_undo_stash_category, by hand, as the role that owns
-- the tables, before an older image starts. The undo of a shared expense that
-- was deleted or edited in the last 24 hours then puts the shares back without
-- their categories. Idempotent.
DROP TABLE IF EXISTS "undo_stash_category";
DROP FUNCTION IF EXISTS undo_stash_category_owner();
-- Without the record the next start applies the migration again.
DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261227200000_undo_stash_category';
