-- A person sees a category on a split they can see: one they are on, or one in a
-- project they are a member of.
--
-- 20261127300000_category_owner_policy narrowed the read policy to the splits a
-- person is on, which dropped what 20260316000001 had given deliberately: a
-- project member who is not on a split could read the category it is filed
-- under. The readers that bypass row level security (a guest's project list,
-- the project activity feed) already showed it to every project viewer, so the
-- two forms disagreed. The set form below puts the project members back; the
-- owner rule stays (the category's owner created the split or is a person on
-- it), so a category attached by someone who does not own it is still shown to
-- nobody.
--
-- category_shown_on_split (one pair) is unchanged: it states the owner rule,
-- and the readers that ask it only read splits their viewer can see (a project's
-- members and guests through the project readers, a person through the split).
-- src/test/migrations/category-shown-agree.pg.test.ts fails if either form
-- drifts from the viewer scope.
--
-- categories_shown_to keeps its signature and grants. Nothing is rewritten.
--
-- category_ids_existing: which of these category ids exist, ids only, whoever
-- owns them. The undo of a split delete restores from a server-held snapshot
-- that carries other people's share categories the restorer cannot read; it
-- asks this, through its own transaction, instead of the owner connection, so a
-- restored share keeps its category and a category deleted since is dropped
-- (no foreign key error). It returns no name, colour or owner, and takes ids the
-- caller already holds.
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

CREATE OR REPLACE FUNCTION categories_shown_to()
RETURNS SETOF TEXT
LANGUAGE SQL
SECURITY DEFINER
STABLE
SET search_path = public, pg_temp
AS $$
  WITH me AS (SELECT current_setting('app.current_user_id', TRUE) AS id),
  seen AS (
    SELECT st."id", st."categoryId", st."createdByType", st."createdById"
    FROM "split_participant" sp
    INNER JOIN "shared_transaction" st ON st."id" = sp."transactionId"
    WHERE sp."participantType" = 'user'
      AND sp."participantId" = (SELECT id FROM me)
      AND st."categoryId" IS NOT NULL
    UNION
    SELECT st."id", st."categoryId", st."createdByType", st."createdById"
    FROM "project_participant" pp
    INNER JOIN "shared_transaction" st ON st."projectId" = pp."projectId"
    WHERE pp."participantType" = 'user'
      AND pp."participantId" = (SELECT id FROM me)
      AND st."categoryId" IS NOT NULL
  )
  SELECT DISTINCT seen."categoryId"
  FROM seen
  INNER JOIN "category" c ON c."id" = seen."categoryId"
  WHERE (seen."createdByType" = 'user' AND seen."createdById" = c."userId")
    OR EXISTS (
      SELECT 1 FROM "split_participant" owner_share
      WHERE owner_share."transactionId" = seen."id"
        AND owner_share."participantType" = 'user'
        AND owner_share."participantId" = c."userId"
    )
$$;
REVOKE ALL ON FUNCTION categories_shown_to() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION categories_shown_to() TO retrospend_app;
