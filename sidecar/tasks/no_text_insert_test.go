package tasks

import (
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// The app posts recurring expenses (src/server/services/recurring-auto-post.ts),
// so their names are sealed with the owner's key. The sidecar never inserts an
// expense or moves a template, which would copy a name it cannot seal.
var forbiddenSQL = regexp.MustCompile(`(?i)(INSERT\s+INTO|COPY)\s+("?public"?\s*\.\s*)?"?expense\b` +
	`|UPDATE\s+(ONLY\s+)?("?public"?\s*\.\s*)?"?recurring_template\b|ProcessRecurring`)

func TestTheSearchSeesEveryWayToWriteIt(t *testing.T) {
	for _, sql := range []string{
		"INSERT INTO expense (id)", `insert into "expense" (id)`, "INSERT INTO\n\t\tpublic.expense (id)",
		`UPDATE "public"."recurring_template" SET x = 1`, "update recurring_template set x = 1", "tasks.ProcessRecurring()",
	} {
		if !forbiddenSQL.MatchString(sql) {
			t.Errorf("not seen: %q", sql)
		}
	}
	for _, sql := range []string{"INSERT INTO expense_tag (id)", `SELECT 1 FROM "expense"`} {
		if forbiddenSQL.MatchString(sql) {
			t.Errorf("seen by mistake: %q", sql)
		}
	}
}

func TestSidecarNeverPostsExpenses(t *testing.T) {
	root := ".."
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(root, path)
		rel = filepath.ToSlash(rel)
		if d.IsDir() || !strings.HasSuffix(rel, ".go") || strings.HasSuffix(rel, "_test.go") {
			return nil
		}
		src, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		if found := forbiddenSQL.FindString(string(src)); found != "" {
			t.Errorf("%s contains %q", rel, found)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
