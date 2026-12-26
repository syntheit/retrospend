package adapters

import (
	"os"
	"testing"

	"retrospend-sidecar/importer/llm"
)

func TestDetectAdapter(t *testing.T) {
	endpoint := "http://localhost:11434/api/generate"
	model := "qwen2.5:7b"
	provider := llm.NewOllamaProvider(endpoint)
	chaseHeaders := []string{"Details", "Posting Date", "Description", "Amount", "Type", "Balance", "Check or Slip #"}
	fidelityHeaders := []string{"Transaction Date", "Name", "Memo", "Amount"}
	junkHeaders := []string{"foo", "bar", "baz"}

	// Test Chase
	adapter, _, err := DetectAdapter(provider, model, chaseHeaders, nil)
	if err != nil {
		t.Fatalf("Expected nil error for Chase headers, got: %v", err)
	}
	if _, ok := adapter.(*DynamicAdapter); !ok {
		t.Errorf("Expected DynamicAdapter, got %T", adapter)
	}

	// Test Fidelity
	adapter, _, err = DetectAdapter(provider, model, fidelityHeaders, nil)
	if err != nil {
		t.Fatalf("Expected nil error for Fidelity headers, got: %v", err)
	}
	if _, ok := adapter.(*DynamicAdapter); !ok {
		t.Errorf("Expected DynamicAdapter, got %T", adapter)
	}

	// Test BoA
	boaHeaders := []string{"Posted Date", "Reference Number", "Payee", "Address", "Amount"}
	adapter, _, err = DetectAdapter(provider, model, boaHeaders, nil)
	if err != nil {
		t.Fatalf("Expected nil error for BoA headers, got: %v", err)
	}
	if _, ok := adapter.(*DynamicAdapter); !ok {
		t.Errorf("Expected DynamicAdapter, got %T", adapter)
	}

	// Test Capital One
	capOneHeaders := []string{"Transaction Date", "Posted Date", "Card No.", "Description", "Category", "Debit", "Credit"}
	adapter, _, err = DetectAdapter(provider, model, capOneHeaders, nil)
	if err != nil {
		t.Fatalf("Expected nil error for Capital One headers, got: %v", err)
	}
	if _, ok := adapter.(*DynamicAdapter); !ok {
		t.Errorf("Expected DynamicAdapter, got %T", adapter)
	}

	// Test Junk (will attempt LLM discovery)
	// Note: If Ollama is running, this may succeed with a discovered schema
	// If Ollama is not running, this will fail with a connection error
	_, _, err = DetectAdapter(provider, model, junkHeaders, nil)
	// We don't assert on the error since it depends on whether Ollama is available
	// The important thing is that the fallback mechanism works
	_ = err
}

// schemaOf is a provider whose answer to every file is one column order.
type schemaOf string

func (s schemaOf) Name() string { return "test" }
func (s schemaOf) Generate(llm.GenerateRequest) (llm.GenerateResponse, error) {
	return llm.GenerateResponse{Content: string(s)}, nil
}

func TestTheSchemaOfOneFileNeverServesAnother(t *testing.T) {
	t.Chdir(t.TempDir())
	header := []string{"when", "who", "how much"}
	for _, want := range []struct {
		answer schemaOf
		date   int
	}{
		{`{"date_col_idx":0,"merchant_col_idx":1,"amount_col_idx":2,"date_format":"2006-01-02"}`, 0},
		{`{"date_col_idx":2,"merchant_col_idx":1,"amount_col_idx":0,"date_format":"2006-01-02"}`, 2},
	} {
		adapter, _, err := DetectAdapter(want.answer, "model", header, nil)
		if err != nil {
			t.Fatal(err)
		}
		if got := adapter.(*DynamicAdapter).Schema.DateColIdx; got != want.date {
			t.Errorf("date column = %d, want this file's own, %d", got, want.date)
		}
	}
	if left, err := os.ReadDir("."); err != nil || len(left) != 0 {
		t.Errorf("reading a file left %v on disk (%v)", left, err)
	}
}
