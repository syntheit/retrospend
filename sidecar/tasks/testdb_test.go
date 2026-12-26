package tasks

import (
	"context"
	"os"
	"strings"
	"testing"

	"retrospend-sidecar/db"
)

// testDB connects to the migrated test database, or skips without one.
func testDB(t *testing.T) *db.DB {
	t.Helper()
	url := os.Getenv("SIDECAR_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("SIDECAR_TEST_DATABASE_URL not set")
	}
	if !strings.Contains(url, "/retrospend_test") {
		t.Fatalf("SIDECAR_TEST_DATABASE_URL must name a retrospend_test database")
	}
	database, err := db.Connect(url)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(database.Close)
	return database
}

// run runs one statement and fails the test when Postgres refuses it.
func run(t *testing.T, database *db.DB, sql string, args ...any) {
	t.Helper()
	if _, err := database.Pool.Exec(context.Background(), sql, args...); err != nil {
		t.Fatalf("%v\n%s", err, sql)
	}
}

// one reads a single value.
func one[T any](t *testing.T, database *db.DB, sql string, args ...any) T {
	t.Helper()
	var v T
	if err := database.Pool.QueryRow(context.Background(), sql, args...).Scan(&v); err != nil {
		t.Fatalf("%v\n%s", err, sql)
	}
	return v
}
