-- An envelope carries a version that moves when a device-editable column changes.
--
-- A device that edits an envelope offline (set a target, rename, regroup)
-- names the version it read; the server refuses the write (409
-- budget_envelope_changed) when the envelope moved since. Envelopes have only
-- updatedAt, which is a stamp and not a client version, so they get a counter
-- of their own.
--
-- One BEFORE UPDATE row trigger owns the rule for every column the device
-- reads or a figure follows: group, icon, color, kind, sort order, the target
-- columns, the leftover rule and its sweep, the Wealth link and its flag, and
-- the archive stamp. Every writer is covered without a list to keep: the
-- envelope services, a debt's terms, a style switch, a Limits edit, the
-- legacy import, the setup, and the foreign keys that clear a column when
-- another row goes (a group, a recurring expense, a debt or a Wealth account
-- deleted: ON DELETE SET NULL changes the row, and the trigger sees it). When
-- one of the listed columns holds a different value than before and the writer
-- did not move the version itself, the version becomes OLD + 1. A write that
-- already moved it (the service's rename, "version" = "version" + 1, in the
-- same statement as a regroup) is not doubled. A write that LOWERS the version
-- is refused: nothing may hold a version back.
--
-- The name is deliberately not read here. It is sealed text, and
-- encryption-at-rest backfills and key rotations rewrite its stored bytes
-- without changing the name; a reseal must never bump. A name present in an
-- edit is versioned by the service, which increments the version in the same
-- statement. limitUndo (server bookkeeping), createdAt and updatedAt (a stamp
-- every write moves) are never read either. Category links are not versioned
-- (the device does not edit them in this tranche).
--
-- The list lives in packages/domain/src/envelope/envelope-version.ts; the test
-- src/test/migrations/envelope-version.pg.test.ts reads it back from this
-- function and fails on a difference.
--
-- A plain BEFORE UPDATE, never "UPDATE OF": that fires on a column in the SET
-- list even with the same value. IS DISTINCT FROM compares values, nulls
-- included. INSERT keeps the version it is given.
--
-- SECURITY INVOKER: it only reads OLD and writes NEW. It needs no EXECUTE for
-- retrospend_app (Postgres checks EXECUTE on a trigger function when the
-- trigger is created, not when it fires). The table-level grant on "envelope"
-- already covers the new column (prisma/grants/app-role.sql).
--
-- Rollback: prisma/rollback/20261129100000_envelope_version.sql.

ALTER TABLE "envelope" ADD COLUMN IF NOT EXISTS "version" integer NOT NULL DEFAULT 0;

CREATE OR REPLACE FUNCTION envelope_version_moves() RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF NEW."version" < OLD."version" THEN
    RAISE EXCEPTION 'An envelope version cannot go down'
      USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW."groupId", NEW."icon", NEW."color", NEW."kind", NEW."sortOrder",
      NEW."targetAmount", NEW."targetMode", NEW."targetCadence",
      NEW."targetMonthlyAmount", NEW."targetCurrency", NEW."targetDueDate",
      NEW."targetRepeat", NEW."targetStartMonth", NEW."targetTemplateId",
      NEW."targetLiabilityId", NEW."leftoverRule", NEW."leftoverSweepToId",
      NEW."wealthAccountId", NEW."wealthDedicated", NEW."archivedAt")
     IS DISTINCT FROM
     (OLD."groupId", OLD."icon", OLD."color", OLD."kind", OLD."sortOrder",
      OLD."targetAmount", OLD."targetMode", OLD."targetCadence",
      OLD."targetMonthlyAmount", OLD."targetCurrency", OLD."targetDueDate",
      OLD."targetRepeat", OLD."targetStartMonth", OLD."targetTemplateId",
      OLD."targetLiabilityId", OLD."leftoverRule", OLD."leftoverSweepToId",
      OLD."wealthAccountId", OLD."wealthDedicated", OLD."archivedAt")
     AND NEW."version" <= OLD."version"
  THEN
    NEW."version" := OLD."version" + 1;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS "envelope_version_moves" ON "envelope";
CREATE TRIGGER "envelope_version_moves" BEFORE UPDATE ON "envelope"
  FOR EACH ROW EXECUTE FUNCTION envelope_version_moves();
