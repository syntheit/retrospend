package failure

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

func TestCodeNeverQuotesWhatTheErrorQuotes(t *testing.T) {
	var into struct {
		Count int `json:"count"`
	}
	err := json.Unmarshal([]byte(`{"count": 918273.45}`), &into)
	if err == nil || !strings.Contains(err.Error(), "918273.45") {
		t.Fatalf("the decoder no longer quotes the value, pick another error: %v", err)
	}
	if got := Code(fmt.Errorf("decode failed: %w", err)); got != "*json.UnmarshalTypeError" {
		t.Errorf("Code = %q, want the type of the root error", got)
	}
}

func TestCodeKeepsTheStatusOfAService(t *testing.T) {
	err := fmt.Errorf("enrichment: %w", &Status{Service: "openrouter", Status: 401})
	if got := Code(err); got != "openrouter status 401" {
		t.Errorf("Code = %q", got)
	}
}
