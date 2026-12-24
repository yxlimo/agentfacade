package httpapi

import (
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// TestManifestInferWithRoutingReachability pins the qoder-cn 400
// "platform ... has no usable credential" root cause: a plugin manifest
// declaring inferWith=session must be the single source of truth for routing
// reachability, /v1/models availability and panel credential slots.
func TestManifestInferWithRoutingReachability(t *testing.T) {
	up := aggChatFake(t, "ok")
	st := openAggStore(t)
	now := time.Now().UnixMilli()
	future := now + int64(time.Hour/time.Millisecond)
	past := now - int64(time.Hour/time.Millisecond)

	insertAggPlatformKind(t, st, "qoder-cn", up.URL(), "qoder-cn", `{"items":["m"]}`)
	insertAggPlatformKind(t, st, "workbuddy-ai", up.URL(), "workbuddy-ai", `{"items":["m"]}`)
	insertAggAccount(t, st, "qcn-1", "qoder-cn", 10, "session:provider:qcn-1",
		fmt.Sprintf(`{"accessToken":"tok","expiresAtMs":%d}`, future))
	insertAggAccount(t, st, "wba-1", "workbuddy-ai", 10, "session:provider:wba-1",
		fmt.Sprintf(`{"accessToken":"tok","expiresAtMs":%d}`, future))
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "pub-qoder-cn", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{{Group: "qoder-cn", UpstreamModel: "m", Weight: 10, Enabled: true}},
	})
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "pub-workbuddy-ai", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{{Group: "workbuddy-ai", UpstreamModel: "m", Weight: 10, Enabled: true}},
	})

	plugins := inferWithFakePlugins{manifests: []pluginrt.Manifest{
		{ID: "qoder-cn", Platforms: []pluginrt.PlatformEntry{{Kind: "qoder-cn", InferWith: "session"}}},
		{ID: "workbuddy", Platforms: []pluginrt.PlatformEntry{{Kind: "workbuddy-ai", InferWith: "session"}}},
	}}
	gw := newAggregateGatewayWithHooks(t, st, up.URL(), plugins)
	body := `{"model":"%s","messages":[{"role":"user","content":"hi"}]}`
	for _, model := range []string{"pub-qoder-cn", "pub-workbuddy-ai"} {
		status, _, out := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions", fmt.Sprintf(body, model), nil)
		if status != http.StatusOK {
			t.Fatalf("%s with a live session = %d (%s), want 200", model, status, out)
		}
	}

	// Expired session: the route must stop before reaching upstream.
	if err := st.UpsertSecret(t.Context(), "session:provider:qcn-1", "session",
		fmt.Sprintf(`{"accessToken":"tok","expiresAtMs":%d}`, past)); err != nil {
		t.Fatalf("UpsertSecret expired: %v", err)
	}
	status, _, out := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions", fmt.Sprintf(body, "pub-qoder-cn"), nil)
	if status != http.StatusBadRequest || !strings.Contains(string(out), "expired credential") {
		t.Fatalf("expired qoder-cn session = %d (%s), want 400 expired credential", status, out)
	}

	// Missing session: no usable credential.
	if _, err := st.DeleteSecret(t.Context(), "session:provider:qcn-1"); err != nil {
		t.Fatalf("DeleteSecret: %v", err)
	}
	status, _, out = doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions", fmt.Sprintf(body, "pub-qoder-cn"), nil)
	if status != http.StatusBadRequest || !strings.Contains(string(out), "no usable credential") {
		t.Fatalf("missing qoder-cn session = %d (%s), want 400 no usable credential", status, out)
	}
}

func TestAPIKeyManifestIgnoresSessionOnlyOnRoutingPath(t *testing.T) {
	up := aggChatFake(t, "ok")
	st := openAggStore(t)
	insertAggPlatformKind(t, st, "og-plat", up.URL(), "responses", `{"items":["m"]}`)
	insertAggAccount(t, st, "og-1", "og-plat", 10, "session:provider:og-1", `{"accessToken":"oauth-tok"}`)
	saveAggModel(t, st, store.AggregateModelRow{
		ID: "pub-og", Enabled: true, Strategy: "single",
		Targets: []store.AggregateTargetRow{{Group: "og-plat", UpstreamModel: "m", Weight: 10, Enabled: true}},
	})
	plugins := inferWithFakePlugins{manifests: []pluginrt.Manifest{{
		ID: "opencode-go",
		Quota: &pluginrt.QuotaManifest{
			BaseURLs:  []string{up.URL()},
			InferWith: "api_key",
		},
	}}}
	gw := newAggregateGatewayWithHooks(t, st, up.URL(), plugins)
	status, _, out := doReq(t, http.MethodPost, gw.URL+"/v1/chat/completions",
		`{"model":"pub-og","messages":[{"role":"user","content":"hi"}]}`, nil)
	if status != http.StatusBadRequest || !strings.Contains(string(out), "no usable credential") {
		t.Fatalf("api_key form with only an OAuth session = %d (%s), want 400 no usable credential", status, out)
	}
}
