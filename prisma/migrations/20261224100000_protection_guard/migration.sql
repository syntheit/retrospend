-- The database refuses a plain personal row for an account that has Advanced
-- protection on (e2ee-plan-2026-12-24 part 6, P25 and P38).
--
-- 1. protection_guard_row(): one BEFORE INSERT OR UPDATE row trigger on every
--    table whose rows protection seals. It finds the row's owner, reads the
--    owner's "protectionState" and refuses the row unless the state is OFF. The
--    tables and how each finds its owner are the inventory's
--    (packages/api-contract/src/protection/inventory.ts); the list below is
--    checked against it by src/test/migrations/protection-guard.pg.test.ts.
--
--    The state is read FOR SHARE. The commit that turns protection on locks the
--    user row FOR NO KEY UPDATE before it reads a single row, so it waits for every
--    writer that already passed this trigger, and a writer that comes later
--    waits for the commit and then reads ON. FOR SHARE and not FOR KEY SHARE, so
--    the guard does not lean on how the state was changed: after a plain UPDATE
--    of the state, a writer with an older snapshot would be handed the old row
--    version, still OFF, by a key share lock, and is refused by this one. The
--    price: while a personal write is open, a change of its owner's user row
--    waits for it.
--
--    SECURITY DEFINER: retrospend_app may not read "protectionState", and must
--    not learn it.
--
--    DELETE has no trigger: the commit's own deletes, their cascades and an
--    account deletion must pass, and removing a plain row is never a leak. Their
--    ON DELETE SET NULL does fire this trigger as an UPDATE. At turn-on the
--    state is still OFF then (it is set last). In an account deletion Postgres
--    deletes the owner's rows, all direct children of the user row, before it
--    empties references between them, so no update is left to refuse. An owner
--    that is not there counts as protected.
--
--    "budget_dirty" holds marks written by triggers on shared tables. A mark for
--    a protected book is dropped instead of refused: raising would fail the
--    shared write of another person. So is a mark for a book that is gone: that
--    writer read the book, then waited for the commit that deleted it, and the
--    foreign key would fail its write too.
-- 2. protection_book_owner(): who a budget book belongs to: its creator, when it
--    is personal and has no other member; null for a shared book or one that is
--    gone. The one statement of that rule (the export and the commit ask it too).
-- 3. "user_protected_columns_check": the personal columns of the user row
--    (SEALED_COLUMNS.User) are empty while the state is not OFF.
--
-- No table changes shape and no grant changes: the functions are the owner's
-- alone (Postgres checks EXECUTE on a trigger function when the trigger is
-- made, not when it fires). Additive and idempotent.
--
-- Rollback: prisma/rollback/20261224100000_protection_guard.sql.

CREATE OR REPLACE FUNCTION protection_book_owner(p_book TEXT) RETURNS TEXT
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  RETURN (
    SELECT b."createdById" FROM "budget_book" b
    WHERE b."id" = p_book AND b."isPersonal"
      AND NOT EXISTS (
        SELECT 1 FROM "budget_member" m
        WHERE m."bookId" = b."id" AND m."userId" <> b."createdById"
      )
  );
END;
$$;
REVOKE ALL ON FUNCTION protection_book_owner(TEXT) FROM PUBLIC, retrospend_app;

-- TG_ARGV[0]: how the row finds its owner (user, creator, book).
-- TG_ARGV[1]: 'skip' drops the row instead of refusing it.
CREATE OR REPLACE FUNCTION protection_guard_row() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  owner_id TEXT;
  state "ProtectionState";
BEGIN
  IF TG_ARGV[0] = 'user' THEN
    owner_id := NEW."userId";
  ELSIF TG_ARGV[0] = 'creator' THEN
    -- The row itself, not protection_book_owner(): a new book has no row to
    -- read. A personal book that got another member is refused as well.
    owner_id := CASE WHEN NEW."isPersonal" THEN NEW."createdById" END;
  ELSE
    owner_id := protection_book_owner(NEW."bookId");
  END IF;
  IF owner_id IS NULL THEN
    -- A mark whose book went while its writer waited for the turn-on.
    -- Two conditions: other tables have no "bookId" to ask for.
    IF TG_ARGV[1] = 'skip' THEN
      IF NOT EXISTS (SELECT 1 FROM "budget_book" b WHERE b."id" = NEW."bookId") THEN
        RETURN NULL;
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  SELECT u."protectionState" INTO state FROM "user" u WHERE u."id" = owner_id FOR SHARE;
  IF state = 'OFF' THEN
    RETURN NEW;
  END IF;
  IF TG_ARGV[1] = 'skip' THEN
    RETURN NULL;
  END IF;
  RAISE EXCEPTION 'Advanced protection is on: % takes no plain row', TG_TABLE_NAME
    USING ERRCODE = 'insufficient_privilege';
END;
$$;
REVOKE ALL ON FUNCTION protection_guard_row() FROM PUBLIC, retrospend_app;

DO $$
DECLARE
  t RECORD;
BEGIN
  FOR t IN
    SELECT * FROM (VALUES
      ('category', '''user''', ''),
      ('recurring_template', '''user''', ''),
      ('account_leg', '''user''', ''),
      ('asset_account', '''user''', ''),
      ('asset_snapshot', '''user''', ''),
      ('asset_history', '''user''', ''),
      ('asset_rate_type', '''user''', ''),
      ('expense', '''user''', ''),
      ('transfer', '''user''', ''),
      ('budget_book', '''creator''', ''),
      ('budget_member', '''book''', ''),
      ('book_period', '''book''', ''),
      ('envelope_group', '''book''', ''),
      ('envelope', '''book''', ''),
      ('envelope_category', '''book''', ''),
      ('budget_movement', '''book''', ''),
      ('month_close', '''book''', ''),
      ('budget_row_value', '''book''', ''),
      ('budget_draft', '''book''', ''),
      ('income_rule', '''book''', ''),
      ('income_rule_run', '''book''', ''),
      ('payoff_plan', '''book''', ''),
      ('wealth_transfer', '''book''', ''),
      ('envelope_change', '''book''', ''),
      ('budget', '''user''', ''),
      ('analytics_category_preference', '''user''', ''),
      ('user_page_setting', '''user''', 'WHEN (NEW."page" <> ''PROFILE'')'),
      ('exchange_rate_favorite', '''user''', ''),
      ('needs_you_snooze', '''user''', ''),
      ('budget_dirty', '''book'', ''skip''', '')
    ) AS v(tbl, args, cond)
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS protection_guard ON %I', t.tbl);
    EXECUTE format(
      'CREATE TRIGGER protection_guard BEFORE INSERT OR UPDATE ON %I
         FOR EACH ROW %s EXECUTE FUNCTION protection_guard_row(%s)',
      t.tbl, t.cond, t.args);
  END LOOP;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'user_protected_columns_check') THEN
    ALTER TABLE "user" ADD CONSTRAINT "user_protected_columns_check" CHECK (
      "protectionState" = 'OFF'
      OR ("monthlyIncome" IS NULL AND "monthlyIncomeCurrency" = 'USD' AND "defaultAccounts" IS NULL)
    );
  END IF;
END $$;
