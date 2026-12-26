package pdf

import (
	"bytes"
	"log"
	"os"
	"strings"
	"testing"

	"retrospend-sidecar/importer/llm"
)

// numbers is a provider that answers with a number where rows belong, which
// the JSON decoder quotes in its error.
type numbers struct{}

func (numbers) Name() string { return "test" }
func (numbers) Generate(llm.GenerateRequest) (llm.GenerateResponse, error) {
	return llm.GenerateResponse{Content: `[{"title":"Dr. Smith","amount":12},{"amount":"x"},918273.45]`}, nil
}

func TestAPageThatFailsIsLoggedByNameOnly(t *testing.T) {
	var logged bytes.Buffer
	log.SetOutput(&logged)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	page := strings.Repeat("Nov 21 Some merchant and a long line of text\n", 700)
	_, metadata, _, err := ParsePDFTransactions(numbers{}, "model", page+"\f"+page+"\f"+page, 1, nil)
	if err == nil || len(metadata.Warnings) == 0 {
		t.Fatalf("no page failed: %v", err)
	}
	quoted := metadata.Warnings[0][strings.Index(metadata.Warnings[0], "also failed: ")+len("also failed: "):]
	if got := logged.String(); strings.Contains(got, quoted) || !strings.Contains(got, "*json.UnmarshalTypeError") {
		t.Errorf("logged:\n%s", got)
	}
}
