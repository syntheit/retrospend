package failure

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
)

func TestNameNeverQuotesWhatTheErrorQuotes(t *testing.T) {
	var into struct {
		Count int `json:"count"`
	}
	err := json.Unmarshal([]byte(`{"count": 918273.45}`), &into)
	if err == nil || !strings.Contains(err.Error(), "918273.45") {
		t.Fatalf("the decoder no longer quotes the value, pick another error: %v", err)
	}
	if got := Name(fmt.Errorf("decode failed: %w", err)); got != "*json.UnmarshalTypeError" {
		t.Errorf("Name = %q, want the type of the root error", got)
	}
}

func TestNameKeepsTheStatusOfAService(t *testing.T) {
	err := fmt.Errorf("enrichment: %w", &Status{Service: "openrouter", Code: 401})
	if got := Name(err); got != "openrouter status 401" {
		t.Errorf("Name = %q", got)
	}
}
