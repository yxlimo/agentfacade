package pipeline

import (
	"context"
	"path/filepath"
	"testing"

	"agentfacade/internal/pluginrt"
)

func TestRealPluginManifestsResolveInferWith(t *testing.T) {
	host := pluginrt.NewHost([]string{filepath.Join("..", "..", "..", "plugins")}, pluginrt.HostOptions{})
	if err := host.Scan(context.Background()); err != nil {
		t.Fatalf("scan: %v", err)
	}
	manifests := ManifestsOf(host)
	for _, tc := range []struct {
		kind, want string
	}{
		{"qoder-cn", InferWithSession},
		{"workbuddy-ai", InferWithSession},
		{"workbuddy", InferWithSession},
		{"minimax", InferWithSession},
		{"qoder", InferWithSession},
		{"zcode", InferWithSession},
		{"responses", InferWithAPIKey},
	} {
		got := InferWithOf(manifests, "", tc.kind, "")
		if got != tc.want {
			t.Errorf("real manifest kind %q inferWith = %q, want %q", tc.kind, got, tc.want)
		}
	}
}
