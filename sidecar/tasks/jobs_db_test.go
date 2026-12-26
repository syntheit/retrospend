package tasks

import (
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"
)

type answer func(*http.Request) (*http.Response, error)

func (a answer) RoundTrip(r *http.Request) (*http.Response, error) { return a(r) }

// ratesFile makes the sync read body instead of the internet.
func ratesFile(t *testing.T, body string) {
	t.Helper()
	before := http.DefaultClient.Transport
	t.Cleanup(func() { http.DefaultClient.Transport = before })
	http.DefaultClient.Transport = answer(func(r *http.Request) (*http.Response, error) {
		if r.URL.String() != exchangeRateURL {
			return nil, errors.New("not the rates file")
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body)), Header: http.Header{}, Request: r}, nil
	})
}

// The whole rate sync on a real database: a rate updated in place, a duplicate
// folded into the one a person starred, a new rate, a stale one deleted, the
// day's history and the status row.
func TestSyncExchangeRatesOnRealDatabase(t *testing.T) {
	database := testDB(t)
	if n := one[int](t, database, `SELECT count(*)::int FROM exchange_rate`); n != 0 {
		t.Fatalf("the test database holds %d rates: empty it first, the sync deletes what its file does not name", n)
	}
	wipe := func() {
		run(t, database, `DELETE FROM exchange_rate`)
		run(t, database, `DELETE FROM exchange_rate_history WHERE date = '2031-06-07'`)
		run(t, database, `DELETE FROM "user" WHERE id = 'rates-user'`)
	}
	wipe()
	t.Cleanup(wipe)

	run(t, database, `INSERT INTO "user" (id, name, username, email) VALUES ('rates-user', 'Rates', 'rates_user', 'rates@pg-test.invalid')`)
	run(t, database, `INSERT INTO exchange_rate (id, date, currency, type, rate, "updatedAt") VALUES
		('r-plain', '2031-06-01', 'ARS', 'blue', 1000, now()),
		('r-star', '2031-06-02', 'ARS', 'blue', 1001, now()),
		('r-stale', '2031-06-01', 'ZZZ', 'official', 5, now())`)
	run(t, database, `INSERT INTO exchange_rate_favorite (id, "userId", "exchangeRateId", "order") VALUES ('f-1', 'rates-user', 'r-star', 0)`)

	ratesFile(t, `{"updatedAt": "2031-06-07T09:00:00Z", "base": "USD", "rates": {"ARS_BLUE": 1468, "BRL": 5.25}, "cryptoRates": {"BTC": 65000.5}}`)
	before := time.Now().Add(-time.Minute)
	if err := SyncExchangeRates(database); err != nil {
		t.Fatal(err)
	}

	got := one[string](t, database, `SELECT string_agg(currency || ' ' || type || ' ' || trim_scale(rate) || ' ' || date::date, ', ' ORDER BY currency) FROM exchange_rate`)
	if want := "ARS blue 1468 2031-06-07, BRL official 5.25 2031-06-07, BTC crypto 65000.5 2031-06-07"; got != want {
		t.Errorf("rates\n got %s\nwant %s", got, want)
	}
	if star := one[string](t, database, `SELECT r.id FROM exchange_rate_favorite f JOIN exchange_rate r ON r.id = f."exchangeRateId" WHERE f.id = 'f-1'`); star != "r-star" {
		t.Errorf("the star is on %q, want r-star", star)
	}
	if n := one[int](t, database, `SELECT count(*)::int FROM exchange_rate_history WHERE date = '2031-06-07'`); n != 3 {
		t.Errorf("history rows for the day = %d, want 3", n)
	}
	status := one[string](t, database, `SELECT value->>'task' FROM system_status WHERE key = 'worker_heartbeat' AND (value->>'lastRun')::timestamptz > $1`, before)
	if status != "exchange_rates" {
		t.Errorf("status task = %q", status)
	}
}

// The two status rows the admin page reads.
func TestStatusRowsOnRealDatabase(t *testing.T) {
	database := testDB(t)
	kinds := []string{mainKind.statusKey, keystoreKind.statusKey}
	run(t, database, `DELETE FROM system_status WHERE key = 'worker_heartbeat' OR key = ANY($1)`, kinds)

	if err := Heartbeat(database); err != nil {
		t.Fatal(err)
	}
	if task := one[string](t, database, `SELECT value->>'task' FROM system_status WHERE key = 'worker_heartbeat'`); task != "heartbeat" {
		t.Errorf("task = %q", task)
	}
	for _, kind := range []backupKind{mainKind, keystoreKind} {
		// Twice: the first inserts the row, the second updates it.
		for _, name := range []string{"one.dump", "two.dump"} {
			saveResult(t.TempDir(), BackupResult{Timestamp: time.Now(), Filename: name, SizeBytes: 7, Success: true}, database, kind)
			if got := one[string](t, database, `SELECT value->>'filename' FROM system_status WHERE key = $1`, kind.statusKey); got != name {
				t.Errorf("%s: filename = %q, want %q", kind.statusKey, got, name)
			}
		}
	}
}
