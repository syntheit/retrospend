package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"retrospend-sidecar/config"
	"retrospend-sidecar/importer/pdf"
)

const runMain = "SIDECAR_TEST_RUN_MAIN"

func TestMain(m *testing.M) {
	if os.Getenv(runMain) != "" {
		os.Args = os.Args[:1]
		main()
		return
	}
	os.Exit(m.Run())
}

// A start deletes the old caches before anything else, even one that then stops
// for a missing setting, as this one does.
func TestAStartDeletesTheOldCaches(t *testing.T) {
	dir := t.TempDir()
	cache := filepath.Join(dir, "data", "enrichment_cache.json")
	if err := os.MkdirAll(filepath.Dir(cache), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cache, []byte(`{"abc":{"title":"Dr. Smith"}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	self, err := filepath.Abs(os.Args[0])
	if err != nil {
		t.Fatal(err)
	}
	start := exec.Command(self)
	start.Dir = dir
	start.Env = []string{runMain + "=1", "TMPDIR=" + t.TempDir()}
	out, err := start.CombinedOutput()
	if err == nil || !strings.Contains(string(out), "DATABASE_URL") {
		t.Fatalf("the start did not stop where it should: %v\n%s", err, out)
	}
	if _, err := os.Stat(cache); !os.IsNotExist(err) {
		t.Errorf("the cache is still there (%v)", err)
	}
}

func TestNothingIsImportedWhileOldFilesAreLeft(t *testing.T) {
	t.Setenv("OLLAMA_ENDPOINT", "http://ollama:11434/api/generate")
	if !canImport(nil, &config.Config{}) {
		t.Error("off with a provider and nothing left on disk")
	}
	if canImport(errors.New("permission denied"), &config.Config{OpenRouterAPIKey: "key"}) {
		t.Error("on although earlier files could not be deleted")
	}
}

// The threat model says that a statement is deleted after the answer. The
// handler defers what newStatementFile gives it for that.
func TestAStatementIsGoneFromTheDiskOnceItWasRead(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("TMPDIR", dir)
	file, remove, err := newStatementFile(".pdf")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := file.WriteString("ACME salary 918273.45"); err != nil {
		t.Fatal(err)
	}
	if left, _ := os.ReadDir(dir); len(left) != 1 || !strings.HasSuffix(left[0].Name(), ".pdf") {
		t.Fatalf("the statement is not where this test looks: %v", left)
	}
	remove()
	if left, _ := os.ReadDir(dir); len(left) != 0 {
		t.Errorf("still on the disk: %v", left)
	}
}

func TestAFailedImportIsLoggedByNameOnly(t *testing.T) {
	var logged, answer bytes.Buffer
	log.SetOutput(&logged)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	var count int
	err := json.Unmarshal([]byte("918273.45"), &count)
	processingFailed(&answer, fmt.Errorf("PDF parsing failed: %w", err), nil)
	if !strings.Contains(answer.String(), "918273.45") {
		t.Fatalf("the error no longer quotes the value: %s", answer.String())
	}
	if got := logged.String(); strings.Contains(got, "918273") || !strings.Contains(got, "*json.UnmarshalTypeError") {
		t.Errorf("logged: %s", got)
	}
}

func TestAPDFOverItsLimitsIsNamedForTheApp(t *testing.T) {
	for err, code := range map[error]string{
		fmt.Errorf("PDF extraction failed: %w", &pdf.LimitError{Limit: "longer than 1m0s"}): "too_large",
		errors.New("PDF parsing failed"): "",
	} {
		var answer bytes.Buffer
		processingFailed(&answer, err, nil)
		var line StreamMessage
		if err := json.Unmarshal(answer.Bytes(), &line); err != nil {
			t.Fatal(err)
		}
		if line.Type != "error" || line.Code != code {
			t.Errorf("%v: type %q, code %q, want %q", err, line.Type, line.Code, code)
		}
	}
}

func TestAnUploadOverTheLimitIsRefused(t *testing.T) {
	send := func(size int) error {
		var body bytes.Buffer
		form := multipart.NewWriter(&body)
		file, err := form.CreateFormFile("file", "March.pdf")
		if err != nil {
			t.Fatal(err)
		}
		file.Write(make([]byte, size))
		form.Close()
		r := httptest.NewRequest(http.MethodPost, "/process", &body)
		r.Header.Set("Content-Type", form.FormDataContentType())
		return parseUpload(httptest.NewRecorder(), r)
	}
	if err := send(50 << 20); err != nil {
		t.Errorf("50 MB, a spreadsheet as the app sends it on: %v", err)
	}
	var tooLarge *http.MaxBytesError
	if err := send(maxUploadBytes); !errors.As(err, &tooLarge) {
		t.Errorf("error = %v, want it refused for its size", err)
	}
}

func TestOnlyAKnownEndingIsReadAndLogged(t *testing.T) {
	for name, want := range map[string]bool{
		"March.csv": true, "Statement.PDF": true, "Rent. Maria March": false, "notes": false,
	} {
		if ext, ok := importedExt(name); ok != want {
			t.Errorf("%q: %q, %v", name, ext, ok)
		}
	}
}
