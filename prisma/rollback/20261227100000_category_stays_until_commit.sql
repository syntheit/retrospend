-- Rollback of 20261227100000_category_stays_until_commit, by hand, as the role
-- that owns the tables: category_ids_existing only reads again. An older image
-- runs with either form. Idempotent.
CREATE OR REPLACE FUNCTION category_ids_existing(p_ids TEXT[])
RETURNS SETOF TEXT
LANGUAGE SQL
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
  SELECT c."id" FROM "category" c WHERE c."id" = ANY (p_ids)
$$;
REVOKE ALL ON FUNCTION category_ids_existing(TEXT[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION category_ids_existing(TEXT[]) TO retrospend_app;
-- Without the record the next start applies the migration again.
DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261227100000_category_stays_until_commit';
