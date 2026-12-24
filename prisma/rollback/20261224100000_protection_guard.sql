-- Rollback of 20261224100000_protection_guard: the personal tables take plain
-- rows again whatever the account's protection state. Run it only while no
-- account has protection on: the server's own guards then stand alone, and a
-- protected account's plain rows would be accepted. Idempotent.
DO $$
DECLARE
  t RECORD;
BEGIN
  FOR t IN
    SELECT c.oid::regclass AS tbl FROM pg_trigger g
    JOIN pg_class c ON c.oid = g.tgrelid
    WHERE g.tgname = 'protection_guard' AND NOT g.tgisinternal
  LOOP
    EXECUTE format('DROP TRIGGER protection_guard ON %s', t.tbl);
  END LOOP;
END $$;
DROP FUNCTION IF EXISTS protection_guard_row();
DROP FUNCTION IF EXISTS protection_book_owner(TEXT);
ALTER TABLE "user" DROP CONSTRAINT IF EXISTS "user_protected_columns_check";
-- Without the record the next start applies the migration again.
DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261224100000_protection_guard';
