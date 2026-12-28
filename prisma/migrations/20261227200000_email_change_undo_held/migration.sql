-- Whether an address that can still be brought back is kept from everyone else
-- (services/email-change-undo.ts). Only one its account had proven is: anyone
-- can sign up with a stranger's address and change away from it, and the
-- stranger must be able to use it. A row from before says false, so nothing is
-- held on a guess.
--
-- Additive and idempotent. The table stays closed to the app role. Rollback:
-- prisma/rollback/20261227200000_email_change_undo_held.sql.

ALTER TABLE "email_change_undo" ADD COLUMN IF NOT EXISTS "held" BOOLEAN NOT NULL DEFAULT false;
