-- The way back after a confirmed email change (services/email-change-undo.ts).
--
-- The link mailed to the old address stops a change while it is pending. Once
-- the new mailbox confirmed it, the same link brings the old address back, for
-- 7 days. "tokenHash" is the SHA-256 of that link's token, never the token;
-- "previousEmail" is the address the change replaced. One row per change, not a
-- column on "user": a second change must not overwrite the way back from the
-- first. A row goes when it is used, with the account, or in the sidecar's
-- retention job once it has expired.
--
-- Row-level security is on with no policy and the app role has no grant: only
-- the owner connection reads or writes it, so prisma/grants/app-role.sql names
-- nothing here. Additive and idempotent. Rollback:
-- prisma/rollback/20261227100000_email_change_undo.sql.

CREATE TABLE IF NOT EXISTS "email_change_undo" (
  "tokenHash"     TEXT         NOT NULL,
  "userId"        TEXT         NOT NULL,
  "previousEmail" VARCHAR(255) NOT NULL,
  "createdAt"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt"     TIMESTAMP(3) NOT NULL,
  CONSTRAINT "email_change_undo_pkey" PRIMARY KEY ("tokenHash"),
  CONSTRAINT "email_change_undo_userId_fkey" FOREIGN KEY ("userId")
    REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX IF NOT EXISTS "email_change_undo_userId_idx" ON "email_change_undo"("userId");
CREATE INDEX IF NOT EXISTS "email_change_undo_previousEmail_idx" ON "email_change_undo"("previousEmail");
ALTER TABLE "email_change_undo" ENABLE ROW LEVEL SECURITY;
