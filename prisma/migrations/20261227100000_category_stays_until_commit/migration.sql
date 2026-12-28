-- A category that a write was told exists stays until that write commits.
--
-- category_ids_existing (20261128100000) says which category ids still exist,
-- for a share written again from a server-held copy (an undo, a correction).
-- It only read them, so when the category's owner turned Advanced protection on
-- at that moment, or deleted the category, the share's foreign key failed and
-- the other person's write answered with a server error.
--
-- It now takes the lock the foreign key takes anyway (KEY SHARE), before the
-- answer: a deletion that is running is waited for and the id is then missing,
-- and one that comes later waits for the caller. That needs VOLATILE, since a
-- STABLE function may not lock and reads its caller's older snapshot.
--
-- Same signature, rights and rows. Additive and idempotent. Rollback:
-- prisma/rollback/20261227100000_category_stays_until_commit.sql.
CREATE OR REPLACE FUNCTION category_ids_existing(p_ids TEXT[])
RETURNS SETOF TEXT
LANGUAGE SQL
SECURITY DEFINER
VOLATILE
SET search_path = public, pg_temp
AS $$
  SELECT c."id" FROM "category" c WHERE c."id" = ANY (p_ids)
  ORDER BY c."id" FOR KEY SHARE
$$;
REVOKE ALL ON FUNCTION category_ids_existing(TEXT[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION category_ids_existing(TEXT[]) TO retrospend_app;
