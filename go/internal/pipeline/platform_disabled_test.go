package pipeline

import (
	"context"
	"testing"

	"agentfacade/internal/store"
)

type disabledGateKeyReader struct {
	secrets map[string]string
}

func (f disabledGateKeyReader) GetSecret(_ context.Context, id string) (store.SecretRow, bool, error) {
	data, ok := f.secrets[id]
	if !ok {
		return store.SecretRow{}, false, nil
	}
	return store.SecretRow{ID: id, Data: data}, true, nil
}

// A disabled platform row serves nothing: its accounts never become
// routing targets, whatever their own switches or credentials say.
func TestTargetsForProvidersSkipsDisabledPlatform(t *testing.T) {
	ctx := context.Background()
	c := &Catalog{
		Keys: disabledGateKeyReader{secrets: map[string]string{
			"key:provider:on-acct:key":  `{"apiKey":"sk-on"}`,
			"key:provider:off-acct:key": `{"apiKey":"sk-off"}`,
		}},
	}
	bases := map[string]string{"chat": "https://api.example/v1"}
	rows := []store.ProviderRow{
		{ID: "on-acct", Platform: "onplat", Kind: "api", Enabled: true, PlatformEnabled: true, Bases: bases, DefaultProtocol: "chat"},
		{ID: "off-acct", Platform: "offplat", Kind: "api", Enabled: true, PlatformEnabled: false, Bases: bases, DefaultProtocol: "chat"},
	}

	targets := c.TargetsForProviders(ctx, rows)
	if len(targets) != 1 {
		t.Fatalf("targets = %+v, want only the enabled platform's account", targets)
	}
	if targets[0].AccountID != "on-acct" {
		t.Fatalf("target account = %q, want on-acct", targets[0].AccountID)
	}
}
