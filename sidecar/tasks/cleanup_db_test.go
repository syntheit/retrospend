package tasks

import (
	"fmt"
	"regexp"
	"slices"
	"testing"
	"time"

	"retrospend-sidecar/db"
)

// The retention job against a real, migrated database. A statement Postgres
// refuses shows only there: the guest clean-up named a parameter it never used
// and failed every night, unseen, because the job logs an error and goes on.

// seedLedger makes a person, a project and an expense of theirs, and removes
// everything named clean-* afterwards.
func seedLedger(t *testing.T, database *db.DB) {
	t.Helper()
	wipe := func() {
		for _, sql := range []string{
			`DELETE FROM fix_request WHERE id LIKE 'clean-%'`,
			`DELETE FROM settlement WHERE id LIKE 'clean-%'`,
			`DELETE FROM payment WHERE id LIKE 'clean-%'`,
			`DELETE FROM shared_transaction WHERE id LIKE 'clean-%'`,
			`DELETE FROM project WHERE id LIKE 'clean-%'`,
			`DELETE FROM guest_session WHERE id LIKE 'clean-%'`,
			`DELETE FROM audit_log_entry WHERE id LIKE 'clean-%'`,
			`DELETE FROM event_log WHERE id LIKE 'clean-%'`,
			`DELETE FROM verification_token WHERE identifier LIKE 'clean-%'`,
			`DELETE FROM "user" WHERE id LIKE 'clean-%'`,
		} {
			run(t, database, sql)
		}
	}
	wipe()
	t.Cleanup(wipe)
	run(t, database, `INSERT INTO "user" (id, name, username, email) VALUES ('clean-user', 'Clean', 'clean_user', 'clean@pg-test.invalid')`)
	run(t, database, `INSERT INTO project (id, name, "createdById", "updatedAt") VALUES ('clean-project', 'Trip', 'clean-user', now())`)
	run(t, database, sharedExpense("clean-expense", "user", "clean-user", "user", "clean-user"))
}

func seedGuest(t *testing.T, database *db.DB, id string, away time.Duration) {
	t.Helper()
	run(t, database,
		`INSERT INTO guest_session (id, name, email, "sessionToken", "projectId", "lastActiveAt") VALUES ($1, 'Guest', $1 || '@pg-test.invalid', $1, 'clean-project', $2)`,
		id, time.Now().UTC().Add(-away))
}

func guestExists(t *testing.T, database *db.DB, id string) bool {
	t.Helper()
	return one[bool](t, database, `SELECT EXISTS (SELECT 1 FROM guest_session WHERE id = $1)`, id)
}

func sharedExpense(id, paidKind, paidBy, madeKind, madeBy string) string {
	return fmt.Sprintf(`INSERT INTO shared_transaction (id, description, amount, currency, date, "paidByType", "paidById", "createdByType", "createdById")
		VALUES ('%s', 'Dinner', 30, 'ARS', now(), '%s', '%s', '%s', '%s')`, id, paidKind, paidBy, madeKind, madeBy)
}

func payment(id, payerKind, payer, payeeKind, payee, byKind, by string) string {
	return fmt.Sprintf(`INSERT INTO payment (id, "payerType", "payerId", "payeeType", "payeeId", amount, currency, "paidOn", "recordedByType", "recordedById")
		VALUES ('%s', '%s', '%s', '%s', '%s', 10, 'ARS', now(), '%s', '%s')`, id, payerKind, payer, payeeKind, payee, byKind, by)
}

func settlement(id, fromKind, from, toKind, to string) string {
	return fmt.Sprintf(`INSERT INTO settlement (id, "fromParticipantType", "fromParticipantId", "toParticipantType", "toParticipantId", amount, currency)
		VALUES ('%s', '%s', '%s', '%s', '%s', 10, 'ARS')`, id, fromKind, from, toKind, to)
}

func fixRequest(id, byKind, by, askedKind, asked string) string {
	return fmt.Sprintf(`INSERT INTO fix_request (id, "transactionId", "requestedByType", "requestedById", "askedType", "askedId")
		VALUES ('%s', 'clean-expense', '%s', '%s', '%s', '%s')`, id, byKind, by, askedKind, asked)
}

// place is where a row names a person: the kind of person and the id.
type place struct{ table, kind, id string }

// namedOnlyIn is, for every place that keeps a guest, a row that names guest g there and nowhere else.
func namedOnlyIn(g string) map[place]string {
	const u = "clean-user"
	id := "clean-" + g
	return map[place]string{
		{"split_participant", "participantType", "participantId"}: fmt.Sprintf(
			`INSERT INTO split_participant (id, "transactionId", "participantType", "participantId", "shareAmount") VALUES ('%s', 'clean-expense', 'guest', '%s', 15)`, id, g),
		{"shared_transaction", "paidByType", "paidById"}:           sharedExpense(id, "guest", g, "user", u),
		{"shared_transaction", "createdByType", "createdById"}:     sharedExpense(id, "user", u, "guest", g),
		{"settlement", "fromParticipantType", "fromParticipantId"}: settlement(id, "guest", g, "user", u),
		{"settlement", "toParticipantType", "toParticipantId"}:     settlement(id, "user", u, "guest", g),
		{"payment", "payerType", "payerId"}:                        payment(id, "guest", g, "user", u, "user", u),
		{"payment", "payeeType", "payeeId"}:                        payment(id, "user", u, "guest", g, "user", u),
		{"payment", "recordedByType", "recordedById"}:              payment(id, "user", u, "shadow", "x", "guest", g),
		{"fix_request", "requestedByType", "requestedById"}:        fixRequest(id, "guest", g, "user", u),
		{"fix_request", "askedType", "askedId"}:                    fixRequest(id, "user", u, "guest", g),
		{"project_participant", "participantType", "participantId"}: fmt.Sprintf(
			`INSERT INTO project_participant (id, "projectId", "participantType", "participantId") VALUES ('%s', 'clean-project', 'guest', '%s')`, id, g),
	}
}

// A guest away for years stays while any record or project names them, each
// place on its own, and that row is left exactly as it was.
func TestAwayGuestStaysWhereverTheyAreNamed(t *testing.T) {
	database := testDB(t)
	const guest = "clean-guest-named"
	// The rows below, not the job's own list: a place dropped from that list must fail here.
	for holder, insert := range namedOnlyIn(guest) {
		t.Run(holder.table+"."+holder.id, func(t *testing.T) {
			seedLedger(t, database)
			seedGuest(t, database, guest, 800*day)
			run(t, database, insert)
			report, err := RunDataRetentionCleanup(database)
			if err != nil {
				t.Fatal(err)
			}
			if !guestExists(t, database, guest) {
				t.Fatal("the guest was deleted while a row names them")
			}
			if report.GuestSessionsKept < 1 {
				t.Errorf("GuestSessionsKept = %d, want the guest counted", report.GuestSessionsKept)
			}
			still := one[int](t, database, fmt.Sprintf(`SELECT count(*)::int FROM %q WHERE %q = 'guest' AND %q = $1`, holder.table, holder.kind, holder.id), guest)
			if still != 1 {
				t.Fatalf("rows naming the guest = %d, want 1", still)
			}
		})
	}
}

// A guest nothing names goes after 90 days, with their name and address, and
// the history keeps the entry under the shared "Deleted Guest" id.
func TestUnnamedGuestIsDeletedAfterNinetyDays(t *testing.T) {
	database := testDB(t)
	seedLedger(t, database)
	seedGuest(t, database, "clean-guest-91", 91*day)
	seedGuest(t, database, "clean-guest-89", 89*day)
	audit := `INSERT INTO audit_log_entry (id, "actorType", "actorId", action, "targetType", "targetId") VALUES ($1, $2, $3, 'CREATED', 'PROJECT', 'clean-project')`
	run(t, database, audit, "clean-a1", "guest", "clean-guest-91")
	run(t, database, audit, "clean-a2", "guest", "clean-guest-89")
	// The same text as a user's id is somebody else.
	run(t, database, audit, "clean-a3", "user", "clean-guest-91")

	report, err := RunDataRetentionCleanup(database)
	if err != nil {
		t.Fatal(err)
	}
	if guestExists(t, database, "clean-guest-91") {
		t.Error("the guest away for 91 days is still there")
	}
	if !guestExists(t, database, "clean-guest-89") {
		t.Error("the guest away for 89 days is gone")
	}
	if report.GuestSessionsDeleted < 1 {
		t.Errorf("GuestSessionsDeleted = %d, want at least 1", report.GuestSessionsDeleted)
	}
	for id, want := range map[string]string{"clean-a1": deletedGuest, "clean-a2": "clean-guest-89", "clean-a3": "clean-guest-91"} {
		if got := one[string](t, database, `SELECT "actorId" FROM audit_log_entry WHERE id = $1`, id); got != want {
			t.Errorf("%s: actor %q, want %q", id, got, want)
		}
	}
}

var holderSQL = regexp.MustCompile(`^SELECT 1 FROM (\w+) WHERE "(\w+)" = 'guest' AND "(\w+)" = g\.id$`)

// A new column that can name a guest must be put in the job's list, and given a
// row above, before the job can miss it.
func TestGuestHoldersCoverTheSchema(t *testing.T) {
	database := testDB(t)
	inSchema := one[[]string](t, database, `
		SELECT array_agg(table_name || '.' || column_name)
		FROM information_schema.columns WHERE table_schema = 'public' AND udt_name = 'ParticipantType'
			AND NOT (table_name = 'audit_log_entry' AND column_name = 'actorType')`)
	var listed, tested []string
	for _, sql := range guestHolders {
		m := holderSQL.FindStringSubmatch(sql)
		if m == nil {
			t.Fatalf("not in the form this test reads: %s", sql)
		}
		listed = append(listed, m[1]+"."+m[2])
	}
	for p := range namedOnlyIn("x") {
		tested = append(tested, p.table+"."+p.kind)
	}
	for _, names := range [][]string{inSchema, listed, tested} {
		slices.Sort(names)
	}
	if !slices.Equal(listed, inSchema) {
		t.Errorf("listed   %v\nin schema %v", listed, inSchema)
	}
	if !slices.Equal(tested, inSchema) {
		t.Errorf("tested   %v\nin schema %v", tested, inSchema)
	}
}

// Every other rule of the job, each with a row past its time and one inside it.
func TestRetentionRules(t *testing.T) {
	database := testDB(t)
	seedLedger(t, database)
	now := time.Now().UTC()

	run(t, database, `INSERT INTO event_log (id, "eventType", timestamp) VALUES ('clean-old', 'FAILED_LOGIN', $1), ('clean-new', 'FAILED_LOGIN', $2)`,
		now.Add(-367*day), now.Add(-364*day))
	run(t, database, `INSERT INTO verification_token (identifier, token, expires) VALUES ('clean-old', 'clean-old', $1), ('clean-new', 'clean-new', $2)`,
		now.Add(-time.Minute), now.Add(time.Hour))
	run(t, database, `INSERT INTO magic_link (id, "projectId", "createdById", "isActive", "createdAt") VALUES
		('clean-old', 'clean-project', 'clean-user', false, $1),
		('clean-new', 'clean-project', 'clean-user', false, $2),
		('clean-live', 'clean-project', 'clean-user', true, $1)`,
		now.Add(-91*day), now.Add(-89*day))
	entry := `INSERT INTO audit_log_entry (id, "actorType", "actorId", action, "targetType", "targetId", timestamp, context) VALUES ($1, 'user', 'clean-user', 'CREATED', 'PROJECT', 'clean-project', $2, $3::jsonb)`
	run(t, database, entry, "clean-old", now.Add(-91*day), `{"ip": "203.0.113.7", "kept": 1}`)
	run(t, database, entry, "clean-new", now.Add(-89*day), `{"ip": "203.0.113.7"}`)
	run(t, database, entry, "clean-no-ip", now.Add(-91*day), `{"kept": 1}`)

	if _, err := RunDataRetentionCleanup(database); err != nil {
		t.Fatal(err)
	}

	for sql, want := range map[string]string{
		`SELECT string_agg(id, ',' ORDER BY id) FROM event_log WHERE id LIKE 'clean-%'`:                                                                                         "clean-new",
		`SELECT string_agg(token, ',' ORDER BY token) FROM verification_token WHERE identifier LIKE 'clean-%'`:                                                                  "clean-new",
		`SELECT string_agg(id, ',' ORDER BY id) FROM magic_link WHERE id LIKE 'clean-%'`:                                                                                        "clean-live,clean-new",
		`SELECT string_agg(id || ' ' || coalesce(context->>'ip', '-') || ' ' || coalesce(context->>'kept', '-'), ',' ORDER BY id) FROM audit_log_entry WHERE id LIKE 'clean-%'`: "clean-new 203.0.113.7 -,clean-no-ip - 1,clean-old redacted 1",
	} {
		if got := one[string](t, database, sql); got != want {
			t.Errorf("got %q, want %q\n%s", got, want, sql)
		}
	}
}
