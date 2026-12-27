-- The categories an undo of a shared expense puts back, beside its stash.
--
-- Deleting a shared expense, or editing somebody off it, keeps what an undo
-- needs in a row of the person who did it ("idempotency_key", sealed with their
-- key, 24 hours). That copy named the categories of everyone on the expense, so
-- when one of them turned Advanced protection on, an id of theirs stayed on the
-- server in a row nobody could search. The copy now leaves the categories out
-- and they are kept here, one row for each share or expense that had one.
--
-- "categoryId" goes with the category (ON DELETE CASCADE), and turning
-- protection on deletes the categories: whoever wrote the copy, and whatever
-- writes one later, the id is gone in the same commit. "stashId" goes with the
-- stash. "userId" is who may undo; the app role adds and reads that person's
-- own rows, and never changes or deletes one.
--
-- Additive and idempotent. Rollback:
-- prisma/rollback/20261227200000_undo_stash_category.sql.

CREATE TABLE IF NOT EXISTS "undo_stash_category" (
  "stashId"        TEXT NOT NULL,
  "rowId"          TEXT NOT NULL,
  "userId"         TEXT NOT NULL,
  "categoryId"     TEXT NOT NULL,
  "categorySource" "ShareCategorySource",
  CONSTRAINT "undo_stash_category_pkey" PRIMARY KEY ("stashId", "rowId"),
  CONSTRAINT "undo_stash_category_stashId_fkey"
    FOREIGN KEY ("stashId") REFERENCES "idempotency_key"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "undo_stash_category_userId_fkey"
    FOREIGN KEY ("userId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "undo_stash_category_categoryId_fkey"
    FOREIGN KEY ("categoryId") REFERENCES "category"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "undo_stash_category_categoryId_idx"
  ON "undo_stash_category"("categoryId");
CREATE INDEX IF NOT EXISTS "undo_stash_category_userId_idx"
  ON "undo_stash_category"("userId");

ALTER TABLE "undo_stash_category" ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS undo_stash_category_own ON "undo_stash_category";
CREATE POLICY undo_stash_category_own ON "undo_stash_category"
  AS PERMISSIVE FOR ALL TO retrospend_app
  USING ("userId" = current_setting('app.current_user_id', TRUE))
  WITH CHECK ("userId" = current_setting('app.current_user_id', TRUE));

GRANT SELECT, INSERT ON "undo_stash_category" TO retrospend_app;
