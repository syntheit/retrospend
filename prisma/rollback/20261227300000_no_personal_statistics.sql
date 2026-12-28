-- Rollback of 20261227300000_no_personal_statistics, by hand, as the role that
-- owns the tables. An older image runs with the statistics off as well, so
-- this is needed only to have them again: from the next ANALYZE on, samples of
-- titles, names and amounts are in pg_statistic. Idempotent.
DO $$
DECLARE
  c RECORD;
BEGIN
  FOR c IN
    SELECT a.attrelid::regclass AS tbl, a.attname AS col
    FROM pg_attribute a
    JOIN pg_class r ON r.oid = a.attrelid
    WHERE r.relnamespace = 'public'::regnamespace AND r.relkind = 'r'
      AND a.attnum > 0 AND NOT a.attisdropped AND a.attstattarget = 0
  LOOP
    EXECUTE format('ALTER TABLE %s ALTER COLUMN %I SET STATISTICS -1', c.tbl, c.col);
  END LOOP;
END $$;
DROP TABLE IF EXISTS "pending_statistics";
-- Without the record the next start applies the migration again.
DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261227300000_no_personal_statistics';
