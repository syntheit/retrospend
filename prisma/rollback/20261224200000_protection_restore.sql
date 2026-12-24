-- Rollback of 20261224200000_protection_restore: the staging table goes, with
-- any rows of a turn-off that never finished (the vault still holds them), and
-- the nine foreign keys are not deferrable again. Idempotent.
DROP TABLE IF EXISTS "protection_restore_row";
ALTER TABLE "account_leg" ALTER CONSTRAINT "account_leg_accountId_fkey" NOT DEFERRABLE;
ALTER TABLE "account_leg" ALTER CONSTRAINT "account_leg_expenseId_fkey" NOT DEFERRABLE;
ALTER TABLE "account_leg" ALTER CONSTRAINT "account_leg_transferId_fkey" NOT DEFERRABLE;
ALTER TABLE "expense" ALTER CONSTRAINT "expense_parentId_fkey" NOT DEFERRABLE;
ALTER TABLE "expense" ALTER CONSTRAINT "expense_budgetEnvelopeId_fkey" NOT DEFERRABLE;
ALTER TABLE "budget_book" ALTER CONSTRAINT "budget_book_defaultEnvelopeId_id_fkey" NOT DEFERRABLE;
ALTER TABLE "envelope_group" ALTER CONSTRAINT "envelope_group_mainEnvelopeId_fkey" NOT DEFERRABLE;
ALTER TABLE "envelope" ALTER CONSTRAINT "envelope_leftoverSweepToId_bookId_fkey" NOT DEFERRABLE;
ALTER TABLE "budget_movement" ALTER CONSTRAINT "budget_movement_revertsId_bookId_fkey" NOT DEFERRABLE;
-- Without the record the next start applies the migration again.
DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20261224200000_protection_restore';
