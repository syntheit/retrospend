package tasks

import (
	"context"
	"fmt"
	"strings"
	"time"

	"retrospend-sidecar/db"

	"github.com/jackc/pgx/v5"
)

// RetentionReport summarises what was deleted/anonymized by RunDataRetentionCleanup.
type RetentionReport struct {
	EventLogsDeleted     int64
	TokensDeleted        int64
	MagicLinksDeleted    int64
	GuestSessionsDeleted int64
	// GuestSessionsKept are past their time, but other people's records or a
	// project still name them.
	GuestSessionsKept int64
	AuditIPsRedacted  int64
}

func (r RetentionReport) String() string {
	return fmt.Sprintf(
		"event_logs=%d tokens=%d magic_links=%d guest_sessions=%d guest_sessions_kept=%d audit_ips_redacted=%d",
		r.EventLogsDeleted,
		r.TokensDeleted,
		r.MagicLinksDeleted,
		r.GuestSessionsDeleted,
		r.GuestSessionsKept,
		r.AuditIPsRedacted,
	)
}

// RunDataRetentionCleanup deletes or anonymizes data that has exceeded its
// retention period. It is safe to run multiple times (idempotent).
//
// Retention rules:
//   - EventLog entries older than 12 months → deleted
//   - Expired VerificationToken / PasswordResetToken / EmailChangeUndo → deleted
//   - Revoked/inactive MagicLinks older than 90 days → deleted
//   - GuestSessions inactive for 90+ days that nothing names any more → deleted
//   - AuditLogEntry.context IP addresses older than 90 days → redacted in-place
func RunDataRetentionCleanup(database *db.DB) (RetentionReport, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()

	report := RetentionReport{}
	now := time.Now().UTC()
	twelveMonthsAgo := now.AddDate(-1, 0, 0)
	ninetyDaysAgo := now.AddDate(0, 0, -90)

	// ── 1. EventLog: delete entries older than 12 months ─────────────────────
	{
		tag, err := database.Pool.Exec(ctx,
			`DELETE FROM event_log WHERE timestamp < $1`,
			twelveMonthsAgo,
		)
		if err != nil {
			return report, fmt.Errorf("cleanup event_log: %w", err)
		}
		report.EventLogsDeleted = tag.RowsAffected()
	}

	// ── 2. Expired VerificationTokens ────────────────────────────────────────
	{
		tag, err := database.Pool.Exec(ctx,
			`DELETE FROM verification_token WHERE expires < $1`,
			now,
		)
		if err != nil {
			return report, fmt.Errorf("cleanup verification_token: %w", err)
		}
		report.TokensDeleted += tag.RowsAffected()
	}

	// ── 3. Expired PasswordResetTokens ───────────────────────────────────────
	// By "expires" alone: the token column holds a hash, and userId and origin
	// (migration 20261118110000_reset_token_hardening) do not matter to a purge.
	{
		tag, err := database.Pool.Exec(ctx,
			`DELETE FROM password_reset_token WHERE expires < $1`,
			now,
		)
		if err != nil {
			return report, fmt.Errorf("cleanup password_reset_token: %w", err)
		}
		report.TokensDeleted += tag.RowsAffected()
	}

	// ── 3b. The way back after an email change, past its 7 days ──────────────
	// Each row holds an address the person has left.
	{
		tag, err := database.Pool.Exec(ctx,
			`DELETE FROM email_change_undo WHERE "expiresAt" < $1`,
			now,
		)
		if err != nil {
			return report, fmt.Errorf("cleanup email_change_undo: %w", err)
		}
		report.TokensDeleted += tag.RowsAffected()
	}

	// ── 4. Revoked/inactive MagicLinks older than 90 days ────────────────────
	{
		tag, err := database.Pool.Exec(ctx,
			`DELETE FROM magic_link WHERE "isActive" = false AND "createdAt" < $1`,
			ninetyDaysAgo,
		)
		if err != nil {
			return report, fmt.Errorf("cleanup magic_link: %w", err)
		}
		report.MagicLinksDeleted = tag.RowsAffected()
	}

	// ── 5. AuditLogEntry: redact IP addresses older than 90 days ─────────────
	//
	// Sets context->'ip' to "redacted" for entries that have an ip key.
	// Other fields in context (project changes, amounts, etc.) are preserved.
	{
		tag, err := database.Pool.Exec(ctx,
			`UPDATE audit_log_entry
			    SET context = jsonb_set(context, '{ip}', '"redacted"')
			  WHERE timestamp < $1
			    AND context IS NOT NULL
			    AND context ? 'ip'
			    AND context->>'ip' != 'redacted'`,
			ninetyDaysAgo,
		)
		if err != nil {
			return report, fmt.Errorf("redact audit_log_entry ips: %w", err)
		}
		report.AuditIPsRedacted = tag.RowsAffected()
	}

	// ── 6. Expired guest sessions (inactive 90+ days) that nothing names ─────
	{
		deleted, kept, err := deleteUnnamedGuests(ctx, database, ninetyDaysAgo)
		if err != nil {
			return report, fmt.Errorf("cleanup guest_session: %w", err)
		}
		report.GuestSessionsDeleted = deleted
		report.GuestSessionsKept = kept
	}

	return report, nil
}

// guestHolders are the places that keep a guest's session alive however long the
// guest has been away: a row of any of these names guest g. A guest rarely comes
// back to the page, while the people they split with go on using what names them:
// without the session a share or a payment has no name, the person's page is gone
// with its open balance, and a member of a project falls out of its next expenses.
// "Inactive" says nothing about any of that, so none of these is ever changed or
// removed here.
//
// Every "ParticipantType" column in the database is in this list or is the audit
// log's actor, handled below (TestGuestHoldersCoverTheSchema).
var guestHolders = []string{
	`SELECT 1 FROM split_participant WHERE "participantType" = 'guest' AND "participantId" = g.id`,
	`SELECT 1 FROM shared_transaction WHERE "paidByType" = 'guest' AND "paidById" = g.id`,
	`SELECT 1 FROM shared_transaction WHERE "createdByType" = 'guest' AND "createdById" = g.id`,
	`SELECT 1 FROM settlement WHERE "fromParticipantType" = 'guest' AND "fromParticipantId" = g.id`,
	`SELECT 1 FROM settlement WHERE "toParticipantType" = 'guest' AND "toParticipantId" = g.id`,
	`SELECT 1 FROM payment WHERE "payerType" = 'guest' AND "payerId" = g.id`,
	`SELECT 1 FROM payment WHERE "payeeType" = 'guest' AND "payeeId" = g.id`,
	`SELECT 1 FROM payment WHERE "recordedByType" = 'guest' AND "recordedById" = g.id`,
	`SELECT 1 FROM fix_request WHERE "requestedByType" = 'guest' AND "requestedById" = g.id`,
	`SELECT 1 FROM fix_request WHERE "askedType" = 'guest' AND "askedId" = g.id`,
	`SELECT 1 FROM project_participant WHERE "participantType" = 'guest' AND "participantId" = g.id`,
}

// deletedGuest is what the audit log's actor becomes, like when a guest deletes
// their own data. The entries' changes keep the old id (who was removed from a
// project, who was on a split), and so may other history: the app calls a guest
// id with no session "Deleted Guest" (guestNameOf in
// src/server/services/deleted-sentinels.ts).
const deletedGuest = "DELETED_GUEST"

// deleteUnnamedGuests deletes the sessions (name, email, token) of guests last
// seen before cutoff that no holder names, and says how many past the cutoff it
// left. All or nothing, in one transaction.
func deleteUnnamedGuests(ctx context.Context, database *db.DB, cutoff time.Time) (deleted, kept int64, err error) {
	tx, err := database.Pool.Begin(ctx)
	if err != nil {
		return 0, 0, fmt.Errorf("begin tx: %w", err)
	}
	defer tx.Rollback(ctx) //nolint:errcheck

	unnamed := "NOT EXISTS (" + strings.Join(guestHolders, ") AND NOT EXISTS (") + ")"
	rows, err := tx.Query(ctx,
		`DELETE FROM guest_session g WHERE g."lastActiveAt" < $1 AND `+unnamed+` RETURNING g.id`,
		cutoff,
	)
	if err != nil {
		return 0, 0, fmt.Errorf("delete: %w", err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return 0, 0, fmt.Errorf("delete: %w", err)
	}

	if _, err := tx.Exec(ctx,
		`UPDATE audit_log_entry SET "actorId" = $1 WHERE "actorType" = 'guest' AND "actorId" = ANY($2)`,
		deletedGuest, ids,
	); err != nil {
		return 0, 0, fmt.Errorf("repoint audit_log_entry: %w", err)
	}

	if err := tx.QueryRow(ctx,
		`SELECT count(*) FROM guest_session WHERE "lastActiveAt" < $1`, cutoff,
	).Scan(&kept); err != nil {
		return 0, 0, fmt.Errorf("count: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return 0, 0, fmt.Errorf("commit: %w", err)
	}
	return int64(len(ids)), kept, nil
}
