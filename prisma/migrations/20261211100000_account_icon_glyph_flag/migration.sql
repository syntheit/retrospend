-- Two more kinds for the mark beside an account.
--   GLYPH  iconValue is a glyph slug ("car")
--   FLAG   iconValue is a lower case country code, or "eu" ("ar")
-- Additive: nothing is backfilled, and the columns' grants and row policies
-- already cover the new values.

-- AlterEnum
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_enum WHERE enumlabel = 'GLYPH' AND enumtypid = (SELECT oid FROM pg_type WHERE typname = 'AccountIconKind')) THEN ALTER TYPE "AccountIconKind" ADD VALUE 'GLYPH'; END IF; END $$;

-- AlterEnum
DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_enum WHERE enumlabel = 'FLAG' AND enumtypid = (SELECT oid FROM pg_type WHERE typname = 'AccountIconKind')) THEN ALTER TYPE "AccountIconKind" ADD VALUE 'FLAG'; END IF; END $$;
