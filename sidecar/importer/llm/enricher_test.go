package llm

import (
	"bytes"
	"encoding/json"
	"log"
	"os"
	"strings"
	"testing"

	"retrospend-sidecar/importer/failure"
	"retrospend-sidecar/importer/models"
)

// answering is a provider that gives every text the same place, and keeps what
// it was asked.
type answering struct {
	location string
	asked    []string
	err      error
}

func (a *answering) Name() string { return "test" }

func (a *answering) Generate(req GenerateRequest) (GenerateResponse, error) {
	a.asked = append(a.asked, req.UserPrompt)
	if a.err != nil {
		return GenerateResponse{}, a.err
	}
	reply, _ := json.Marshal(map[string]any{"enriched": []EnrichOutput{
		{Index: 0, Title: "Cafe", Location: a.location, Category: "Cafe"},
	}})
	return GenerateResponse{Content: string(reply)}, nil
}

func enrich(t *testing.T, a *answering, titles ...string) ([]models.NormalizedTransaction, error) {
	t.Helper()
	var given []models.NormalizedTransaction
	for _, title := range titles {
		given = append(given, models.NormalizedTransaction{Title: title})
	}
	out, _, _, err := EnrichTransactions(a, "model", given, []string{"Cafe"}, 20, 1, nil)
	return out, err
}

func TestOnePersonsAnswersNeverServeAnother(t *testing.T) {
	t.Chdir(t.TempDir())
	alice, bob := &answering{location: "Quilmes"}, &answering{location: "Boston"}
	if _, err := enrich(t, alice, "CAFE MARTINEZ"); err != nil {
		t.Fatal(err)
	}
	got, err := enrich(t, bob, "CAFE MARTINEZ")
	if err != nil {
		t.Fatal(err)
	}
	if len(bob.asked) != 1 || got[0].Location != "Boston" {
		t.Errorf("the second import asked %d times and got %q, want its own answer", len(bob.asked), got[0].Location)
	}
	left, err := os.ReadDir(".")
	if err != nil || len(left) != 0 {
		t.Errorf("an import left %v on disk (%v)", left, err)
	}
}

func TestAMerchantIsAskedForOnceInAnImport(t *testing.T) {
	a := &answering{location: "Quilmes"}
	got, err := enrich(t, a, "CAFE MARTINEZ", "CAFE MARTINEZ", "CAFE MARTINEZ")
	if err != nil {
		t.Fatal(err)
	}
	if len(a.asked) != 1 || strings.Count(a.asked[0], "MARTINEZ") != 1 {
		t.Errorf("asked %q", a.asked)
	}
	for i, tx := range got {
		if tx.Location != "Quilmes" {
			t.Errorf("row %d has %q", i, tx.Location)
		}
	}
}

func TestAFailedBatchIsLoggedByNameOnly(t *testing.T) {
	var logged bytes.Buffer
	log.SetOutput(&logged)
	t.Cleanup(func() { log.SetOutput(os.Stderr) })
	var number int
	quoting := json.Unmarshal([]byte("918273.45"), &number)
	if quoting == nil || !strings.Contains(quoting.Error(), "918273.45") {
		t.Fatalf("the error no longer quotes the value: %v", quoting)
	}
	for _, err := range []error{quoting, &failure.Status{Service: "openrouter", Status: 401}} {
		if _, failed := enrich(t, &answering{err: err}, "CAFE MARTINEZ"); failed == nil {
			t.Fatal("an import whose every batch failed went through")
		}
	}
	if got := logged.String(); strings.Contains(got, "918273") || !strings.Contains(got, "openrouter status 401") {
		t.Errorf("logged:\n%s", got)
	}
}
