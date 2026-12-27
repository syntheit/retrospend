package pdf

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// standIn puts a shell script in pdftotext's place. PATH holds nothing else, so
// it may use the shell's own words only.
func standIn(t *testing.T, script string) {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "pdftotext"), []byte("#!/bin/sh\n"+script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir)
}

func TestExtractTextFromPDFHandsOverNoEnvironment(t *testing.T) {
	t.Setenv("DATABASE_URL", "postgresql://owner:hunter2@postgres/db")
	t.Setenv("OPENROUTER_API_KEY", "sk-hunter2")
	// The shell's own list of what it was given (and PWD, which it sets).
	standIn(t, "export\n")
	text, err := ExtractTextFromPDF("ignored.pdf")
	if err != nil {
		t.Fatal(err)
	}
	for _, given := range []string{"hunter2", "DATABASE_URL", "OPENROUTER_API_KEY", "PATH="} {
		if strings.Contains(text, given) {
			t.Errorf("pdftotext was given %s:\n%s", given, text)
		}
	}
}

func TestExtractTextFromPDFStopsAtItsTime(t *testing.T) {
	before := maxReadTime
	maxReadTime = 200 * time.Millisecond
	t.Cleanup(func() { maxReadTime = before })
	standIn(t, "while :; do :; done\n")
	start := time.Now()
	_, err := ExtractTextFromPDF("ignored.pdf")
	var limit *LimitError
	if !errors.As(err, &limit) {
		t.Errorf("error = %v, want a LimitError", err)
	}
	if took := time.Since(start); took > 5*time.Second {
		t.Errorf("took %s", took)
	}
}

func TestExtractTextFromPDFStopsAtTooMuchText(t *testing.T) {
	standIn(t, `x=0123456789abcdef
while [ ${#x} -lt 65536 ]; do x=$x$x; done
while :; do echo "$x"; done
`)
	// Far from the time limit, which would end it too.
	start := time.Now()
	text, err := ExtractTextFromPDF("ignored.pdf")
	if took := time.Since(start); took > maxReadTime/3 {
		t.Errorf("took %s", took)
	}
	var limit *LimitError
	if !errors.As(err, &limit) || !strings.Contains(limit.Limit, "text") || text != "" {
		t.Errorf("error = %v with %d bytes, want the text limit and none", err, len(text))
	}
}

func TestExtractTextFromPDFKeepsAShortErrorOnly(t *testing.T) {
	standIn(t, `x=0123456789abcdef
while [ ${#x} -lt 131072 ]; do x=$x$x; done
echo "$x" >&2
exit 1
`)
	_, err := ExtractTextFromPDF("ignored.pdf")
	if err == nil || len(err.Error()) > maxStderrBytes+200 {
		t.Errorf("the error is %d bytes long", len(err.Error()))
	}
}

func TestExtractTextFromPDF(t *testing.T) {
	text, err := ExtractTextFromPDF("testdata/hello.pdf")
	if err != nil {
		t.Fatalf("Failed to extract text from PDF: %v", err)
	}

	if got := strings.TrimSpace(text); got != "Hello Retrospend" {
		t.Errorf("extracted text = %q, want %q", got, "Hello Retrospend")
	}
}

func TestExtractTextFromPDFKeepsWarningsOut(t *testing.T) {
	// A stand-in pdftotext that succeeds but also warns on stderr, as the
	// real one does for slightly broken statements.
	dir := t.TempDir()
	script := "#!/bin/sh\necho 'Syntax Warning: bad xref' >&2\necho 'Statement text'\n"
	if err := os.WriteFile(filepath.Join(dir, "pdftotext"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir)

	text, err := ExtractTextFromPDF("ignored.pdf")
	if err != nil {
		t.Fatalf("Failed to extract text from PDF: %v", err)
	}
	if text != "Statement text\n" {
		t.Errorf("extracted text = %q, want only stdout", text)
	}
}

func TestExtractTextFromPDFReportsStderrOnFailure(t *testing.T) {
	dir := t.TempDir()
	script := "#!/bin/sh\necho 'I/O Error: Couldn'\\''t open file' >&2\nexit 1\n"
	if err := os.WriteFile(filepath.Join(dir, "pdftotext"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir)

	_, err := ExtractTextFromPDF("missing.pdf")
	if err == nil || !strings.Contains(err.Error(), "Couldn't open file") {
		t.Fatalf("error = %v, want it to include pdftotext's stderr", err)
	}
}

func TestExtractTextFromPrivateStatement(t *testing.T) {
	// A real bank statement, kept out of the repo because it is private data.
	// It runs only where a local copy exists.
	filePath := "../../data/Capital One REI Mastercard CC/Statement_012026_5258.pdf"
	if _, err := os.Stat(filePath); err != nil {
		t.Skipf("private statement not present: %v", err)
	}

	text, err := ExtractTextFromPDF(filePath)
	if err != nil {
		t.Fatalf("Failed to extract text from PDF: %v", err)
	}
	if len(text) == 0 {
		t.Error("Extracted text is empty, expected content")
	}
}
