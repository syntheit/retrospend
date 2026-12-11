-- Rollback for migration 20261211100000_account_icon_glyph_flag. Not a
-- migration: Prisma never runs this file. Migrations run on container start,
-- so an image rollback cannot undo that migration; run this by hand, as the
-- role that owns the tables (the one that ran the migrations), before starting
-- the older image:
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f prisma/rollback/20261211100000_account_icon_glyph_flag.sql
--
-- A Postgres enum cannot lose a value, so GLYPH and FLAG stay in the type. The
-- older image cannot read an account that holds one (its client does not know
-- the value), so this clears the icon on those accounts (they show the default
-- mark again), and in any account an Undo can still bring back (the undo stash
-- of a delete, kept 24 hours), so Undelete works on the older image. A stash
-- sealed with the owner's key is the object { "sealed": "..." } to SQL, and is
-- left alone: on a sealed server an Undelete of an account with a glyph or flag
-- icon deleted in the last day fails on the older image until that stash
-- expires. Everything else about it is unchanged. It deletes only this migration's row
-- from "_prisma_migrations", so that starting this release again applies the
-- migration again (it adds nothing that is there already).
-- Checked by src/test/migrations/account-icon-glyph-flag.pg.test.ts.
-- Idempotent: running it twice changes nothing more.

UPDATE "asset_account"
SET "iconKind" = NULL, "iconValue" = NULL
WHERE "iconKind"::text IN ('GLYPH', 'FLAG');

UPDATE "idempotency_key"
SET "responseBody" = jsonb_set(
  jsonb_set("responseBody", '{account,iconKind}', 'null'::jsonb),
  '{account,iconValue}', 'null'::jsonb)
WHERE "requestHash" = 'undo-stash'
  AND jsonb_typeof("responseBody") = 'object'
  AND "responseBody" #>> '{account,iconKind}' IN ('GLYPH', 'FLAG');

DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261211100000_account_icon_glyph_flag';
