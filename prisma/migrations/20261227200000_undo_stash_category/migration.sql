-- The categories an undo of a shared expense puts back, beside its stash.
--
-- Deleting a shared expense, or editing somebody off it, keeps what an undo
-- needs in a row of the person who did it ("idempotency_key", sealed with their
-- key, 24 hours). That copy named the categories of everyone on the expense, so
-- when one of them turned Advanced protection on, an id of theirs stayed on the
-- server in a row nobody could search. The copy now leaves the categories out
-- and they are kept here, one row for each share or expense that had one.
--
-- "categoryId" is no foreign key: a category that is merged into another and
-- brought back by the undo of the merge has its old id again, and so must the
-- share that comes back after that. An undo asks whether the category exists.
-- Turning protection on deletes every row that names a category of the
-- person's, also one that is gone since, whoever may undo
-- (services/protection/turn-on.ts). It finds them by "categoryOwnerId", which a
-- trigger fills in from the category itself, whatever the writer says; no
-- category, no row. Nobody can add one meanwhile, since that trigger holds the
-- category until the writer commits. No foreign key either: the deletion of an
-- account would wait for somebody's undo. "stashId" goes with
-- the stash. "userId" is who may undo; the app role adds and reads that
-- person's own rows, and never changes or deletes one.
--
-- Additive and idempotent. Rollback:
-- prisma/rollback/20261227200000_undo_stash_category.sql.

CREATE TABLE IF NOT EXISTS "undo_stash_category" (
  "stashId"         TEXT NOT NULL,
  "rowId"           TEXT NOT NULL,
  "userId"          TEXT NOT NULL,
  "categoryId"      TEXT NOT NULL,
  "categoryOwnerId" TEXT NOT NULL,
  "categorySource"  "ShareCategorySource",
  CONSTRAINT "undo_stash_category_pkey" PRIMARY KEY ("stashId", "rowId"),
  CONSTRAINT "undo_stash_category_stashId_fkey"
    FOREIGN KEY ("stashId") REFERENCES "idempotency_key"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "undo_stash_category_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "undo_stash_category_categoryOwnerId_idx"
  ON "undo_stash_category"("categoryOwnerId");
CREATE INDEX IF NOT EXISTS "undo_stash_category_userId_idx"
  ON "undo_stash_category"("userId");

CREATE OR REPLACE FUNCTION undo_stash_category_owner() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  SELECT c."userId" INTO NEW."categoryOwnerId"
  FROM "category" c WHERE c."id" = NEW."categoryId" FOR KEY SHARE;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION undo_stash_category_owner() FROM PUBLIC, retrospend_app;
DROP TRIGGER IF EXISTS undo_stash_category_owner ON "undo_stash_category";
CREATE TRIGGER undo_stash_category_owner BEFORE INSERT ON "undo_stash_category"
  FOR EACH ROW EXECUTE FUNCTION undo_stash_category_owner();

ALTER TABLE "undo_stash_category" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS undo_stash_category_own ON "undo_stash_category";
CREATE POLICY undo_stash_category_own ON "undo_stash_category"
  AS PERMISSIVE FOR ALL TO retrospend_app
  USING ("userId" = current_setting('app.current_user_id', TRUE))
  WITH CHECK ("userId" = current_setting('app.current_user_id', TRUE));

GRANT SELECT, INSERT ON "undo_stash_category" TO retrospend_app;
