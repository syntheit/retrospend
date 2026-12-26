package leftovers

import (
	"os"
	"path/filepath"
	"testing"
)

const cached = `{"abc":{"title":"Dr. Smith","location":"Quilmes","category":"Health"}}`

func write(t *testing.T, path string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(cached), 0o644); err != nil {
		t.Fatal(err)
	}
}

func isGone(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Lstat(path); !os.IsNotExist(err) {
		t.Errorf("%s is still there (%v)", path, err)
	}
}

// inFreshPlace runs the test in an empty working and temporary directory, with
// an empty folder in the place of /app/data.
func inFreshPlace(t *testing.T) (appData string) {
	t.Helper()
	t.Chdir(t.TempDir())
	t.Setenv("TMPDIR", t.TempDir())
	t.Setenv("ENRICHMENT_CACHE_PATH", "")
	t.Setenv("SCHEMA_CACHE_PATH", "")
	appData = t.TempDir()
	before := oldCacheDirs
	oldCacheDirs = []string{"data", appData}
	t.Cleanup(func() { oldCacheDirs = before })
	return appData
}

func clear(t *testing.T) {
	t.Helper()
	if err := Clear(); err != nil {
		t.Fatal(err)
	}
}

func TestClearDeletesTheCachesAtTheirDefaultPaths(t *testing.T) {
	appData := inFreshPlace(t)
	paths := []string{
		"data/enrichment_cache.json",
		"data/schema_cache.json",
		filepath.Join(appData, "enrichment_cache.json"),
		filepath.Join(appData, "schema_cache.json"),
	}
	for _, path := range paths {
		write(t, path)
	}
	write(t, "data/other.json")
	clear(t)
	for _, path := range paths {
		isGone(t, path)
	}
	if _, err := os.Stat("data/other.json"); err != nil {
		t.Errorf("a file that is no cache went too: %v", err)
	}
}

func TestClearDeletesTheCachesAtTheConfiguredPaths(t *testing.T) {
	inFreshPlace(t)
	dir := t.TempDir()
	merchants, schemas := filepath.Join(dir, "m.json"), filepath.Join(dir, "s.json")
	write(t, merchants)
	write(t, schemas)
	// A configured path does not hide the default one.
	write(t, "data/enrichment_cache.json")
	t.Setenv("ENRICHMENT_CACHE_PATH", merchants)
	t.Setenv("SCHEMA_CACHE_PATH", schemas)
	clear(t)
	for _, path := range []string{merchants, schemas, "data/enrichment_cache.json"} {
		isGone(t, path)
	}
}

func TestClearEmptiesTheFileBehindALink(t *testing.T) {
	inFreshPlace(t)
	dir := t.TempDir()
	target, link := filepath.Join(dir, "real.json"), filepath.Join(dir, "link.json")
	write(t, target)
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	t.Setenv("ENRICHMENT_CACHE_PATH", link)
	clear(t)
	isGone(t, link)
	if left, err := os.ReadFile(target); err != nil || len(left) != 0 {
		t.Errorf("the linked file still holds %d bytes (%v)", len(left), err)
	}
}

func TestClearLeavesAConfiguredFolderAlone(t *testing.T) {
	inFreshPlace(t)
	dir := t.TempDir()
	t.Setenv("ENRICHMENT_CACHE_PATH", dir)
	clear(t)
	if _, err := os.Stat(dir); err != nil {
		t.Errorf("the folder went: %v", err)
	}
}

func TestClearDeletesTheStatementOfAnImportThatWasCutOff(t *testing.T) {
	inFreshPlace(t)
	temp := os.Getenv("TMPDIR")
	clear(t)
	statement, err := os.CreateTemp("", "import-*.pdf")
	if err != nil {
		t.Fatal(err)
	}
	statement.Close()
	// The process dies here, and the next one starts in the same place.
	t.Setenv("TMPDIR", temp)
	clear(t)
	isGone(t, statement.Name())
}
