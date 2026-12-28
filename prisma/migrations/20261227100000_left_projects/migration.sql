-- budget_book."leftProjects": where a project counted in the person's budget
-- ("Count my share in"), kept when somebody else takes them off it, for finished
-- months that have not closed yet:
-- {"months": {"202612": {"<project>": "<envelope>" or null}}}.
-- Those months close with it, and the first close after that empties it. A phone
-- with protection on also keeps "seen" there, sealed with the book
-- (leftProjectsSchema). Ids only. The setting itself goes with the membership, and a month closes with the
-- person's next visit, so without this December would close by category.
--
-- Additive: one nullable column on a table whose row-level security, grants
-- (budget_book, app-role.sql) and protection guard already cover it. Nothing is
-- backfilled.
--
-- Rollback: prisma/rollback/20261227100000_left_projects.sql.

ALTER TABLE "budget_book" ADD COLUMN IF NOT EXISTS "leftProjects" JSONB;
