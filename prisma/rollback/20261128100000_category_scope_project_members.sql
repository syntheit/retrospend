-- Rollback for migration 20261128100000_category_scope_project_members. Not a
-- migration: Prisma never runs this file. Migrations run on container start, so
-- an image rollback cannot undo that migration; run this by hand, as the role
-- that owns the tables (the one that ran the migrations), before starting the
-- older image:
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f prisma/rollback/20261128100000_category_scope_project_members.sql
--
-- It puts back the categories_shown_to of 20261127300000_category_owner_policy
-- (a category is read only through splits the person is on, so a project
-- member who is not on a split no longer reads its category) and deletes only
-- this migration's row from "_prisma_migrations", so starting this release
-- again applies the migration again. It touches nothing else of
-- 20261127300000_category_owner_policy (policies, category_shown_on_split) and
-- nothing of 20261127200000_category_version. Checked by
-- src/test/migrations/category-scope-project-members.pg.test.ts.
-- Idempotent: running it twice changes nothing more.

CREATE OR REPLACE FUNCTION categories_shown_to()
RETURNS SETOF TEXT
LANGUAGE SQL
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT DISTINCT st."categoryId"
  FROM "split_participant" me
  INNER JOIN "shared_transaction" st ON st."id" = me."transactionId"
  INNER JOIN "category" c ON c."id" = st."categoryId"
  WHERE me."participantType" = 'user'
    AND me."participantId" = current_setting('app.current_user_id', TRUE)
    AND (
      (st."createdByType" = 'user' AND st."createdById" = c."userId")
      OR EXISTS (
        SELECT 1 FROM "split_participant" owner_share
        WHERE owner_share."transactionId" = st."id"
          AND owner_share."participantType" = 'user'
          AND owner_share."participantId" = c."userId"
      )
    )
$$;
REVOKE ALL ON FUNCTION categories_shown_to() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION categories_shown_to() TO retrospend_app;

DROP FUNCTION IF EXISTS category_ids_existing(TEXT[]);

DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261128100000_category_scope_project_members';
