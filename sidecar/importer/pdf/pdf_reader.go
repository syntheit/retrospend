package pdf

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"os/exec"
	"time"
)

// What one PDF may cost. A statement takes well under a second and gives some
// kilobytes of text; a hostile one of a few kilobytes can unpack to gigabytes.
const (
	maxTextBytes   = 20 << 20
	maxStderrBytes = 64 << 10
)

// A variable so a test need not wait a minute.
var maxReadTime = 60 * time.Second

// LimitError says which limit a PDF ran into.
type LimitError struct{ Limit string }

func (e *LimitError) Error() string { return "the PDF is too much to read: " + e.Limit }

// ExtractTextFromPDF extracts all text from a PDF file located at filePath using pdftotext.
//
// The file is a stranger's and pdftotext parses it in C++, so it gets an empty
// environment: ours holds the database's URL and the API keys.
func ExtractTextFromPDF(filePath string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), maxReadTime)
	defer cancel()
	cmd := exec.CommandContext(ctx, "pdftotext", "-layout", filePath, "-")
	// Not nil, which would hand over our own.
	cmd.Env = []string{}
	// A child of pdftotext that keeps the pipe open does not keep us.
	cmd.WaitDelay = time.Second
	// pdftotext prints warnings (for example "Syntax Warning: ...") to stderr
	// even when it succeeds. Keep them apart so they never become statement text.
	stdout := &cappedBuffer{max: maxTextBytes, onFull: cancel}
	stderr := &cappedBuffer{max: maxStderrBytes}
	cmd.Stdout, cmd.Stderr = stdout, stderr
	err := cmd.Run()
	if stdout.full {
		return "", &LimitError{fmt.Sprintf("more than %d MB of text", maxTextBytes>>20)}
	}
	if ctx.Err() == context.DeadlineExceeded {
		return "", &LimitError{fmt.Sprintf("longer than %s", maxReadTime)}
	}
	if err != nil {
		return "", fmt.Errorf("pdftotext failed: %w, stderr: %s", err, stderr.String())
	}
	return stdout.String(), nil
}

// cappedBuffer keeps the first max bytes written to it. Past them it drops the
// rest, and with onFull refuses it and calls that once. The buffer is not
// embedded: io.Copy would find its ReadFrom and go around the limit.
type cappedBuffer struct {
	kept   bytes.Buffer
	max    int
	full   bool
	onFull func()
}

func (b *cappedBuffer) Write(p []byte) (int, error) {
	room := b.max - b.kept.Len()
	if len(p) <= room {
		return b.kept.Write(p)
	}
	b.kept.Write(p[:room])
	b.full = true
	if b.onFull != nil {
		b.onFull()
		return room, io.ErrShortWrite
	}
	return len(p), nil
}

func (b *cappedBuffer) String() string { return b.kept.String() }
