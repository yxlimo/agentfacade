package pipeline

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"agentfacade/internal/dialect"
	"agentfacade/internal/ir"
	"agentfacade/internal/pluginrt"
)

func TestProbeInferenceUpstreamErrorReturnsRawBody(t *testing.T) {
	const modelName = "probe-model"
	body := `{"error":{"message":"model probe-model not found","code":"model_not_found"},"detail":"` + strings.Repeat("tail-", 2048) + `"}`
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusNotFound)
		_, _ = w.Write([]byte(body))
	}))
	defer up.Close()

	target := Target{
		AccountRef:    "acct-1",
		AccountID:     "acct-1",
		PlatformID:    "probeplat",
		PlatformLabel: "Probe Platform",
		BaseURL:       up.URL + "/v1",
		Dialect:       dialect.DialectChat,
		APIKey:        "sk-probe",
	}
	pipe := &Pipe{}
	res, err := pipe.ProbeInference(context.Background(), target, modelName, "hi", "", 16)
	if err == nil {
		t.Fatalf("ProbeInference err = nil, want upstream 404 failure")
	}
	if res.Status != http.StatusNotFound {
		t.Fatalf("ProbeResult.Status = %d, want 404", res.Status)
	}
	var ue *UpstreamError
	if !errors.As(err, &ue) {
		t.Fatalf("probe error %T %v is not *UpstreamError", err, err)
	}
	if ue.Status != http.StatusNotFound || string(ue.Body) != body {
		t.Fatalf("UpstreamError = {%d %q}, want {%d %q}", ue.Status, ue.Body, http.StatusNotFound, body)
	}
}

func TestProbeInferenceEmptyUpstreamBodyKeepsStatus(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	}))
	defer up.Close()

	target := Target{
		AccountRef: "acct-2",
		AccountID:  "acct-2",
		PlatformID: "emptyplat",
		BaseURL:    up.URL,
		Dialect:    dialect.DialectChat,
		APIKey:     "sk-empty",
	}
	pipe := &Pipe{}
	res, err := pipe.ProbeInference(context.Background(), target, "probe-empty", "hi", "", 16)
	if err == nil {
		t.Fatalf("ProbeInference err = nil, want upstream 404 failure")
	}
	if res.Status != http.StatusNotFound {
		t.Fatalf("ProbeResult.Status = %d, want 404", res.Status)
	}
	var ue *UpstreamError
	if !errors.As(err, &ue) {
		t.Fatalf("probe error %T %v is not *UpstreamError", err, err)
	}
	if ue.Status != http.StatusNotFound || len(ue.Body) != 0 {
		t.Fatalf("UpstreamError = {%d %q}, want status 404 with empty body", ue.Status, ue.Body)
	}
}

type probeFakePluginHost struct {
	id     string
	result pluginrt.ForwardResult
	err    error
	calls  int
}

func (h *probeFakePluginHost) CallStream(context.Context, string, []byte, io.Reader, func(ir.Event) error) error {
	return nil
}

func (h *probeFakePluginHost) CallForward(ctx context.Context, pluginID string, reqJSON []byte, sink func(ir.Event) error) (int, error) {
	res, err := h.CallForwardResult(ctx, pluginID, reqJSON, sink)
	if err != nil {
		return 0, err
	}
	return res.Status, nil
}

func (h *probeFakePluginHost) CallForwardResult(context.Context, string, []byte, func(ir.Event) error) (pluginrt.ForwardResult, error) {
	h.calls++
	return h.result, h.err
}

func (h *probeFakePluginHost) HasHook(pluginID, hook string) bool {
	return pluginID == h.id && hook == "forward"
}

func (h *probeFakePluginHost) List() []pluginrt.Plugin {
	return []pluginrt.Plugin{{
		State: pluginrt.StateActive,
		Manifest: pluginrt.Manifest{
			ID:             h.id,
			Platforms: []pluginrt.PlatformEntry{{
				Kind:           "openai",
				DefaultBaseURL: "http://plugin-manifest.example/v1",
			}},
		},
	}}
}

func TestProbeInferencePluginForwardKeepsFullPluginError(t *testing.T) {
	raw := `plugin forward exploded: upstream said {"error":{"message":"quota exhausted for account 7"}} ` + strings.Repeat("tail-", 2048)
	host := &probeFakePluginHost{id: "simtest", err: errors.New(raw)}
	target := Target{
		PluginID:   "simtest",
		AccountRef: "acct-a",
		AccountID:  "acct-a",
		PlatformID: "simtest",
		Dialect:    dialect.DialectChat,
	}
	pipe := &Pipe{Host: host}
	_, err := pipe.ProbeInference(context.Background(), target, "sim-model", "hi", "", 16)
	if err == nil {
		t.Fatalf("ProbeInference err = nil, want plugin forward failure")
	}
	if host.calls != 1 {
		t.Fatalf("plugin forward calls = %d, want 1", host.calls)
	}
	msg := err.Error()
	if !strings.Contains(msg, raw) {
		t.Fatalf("probe error = %q, want raw plugin error %q", msg, raw)
	}
	for _, banned := range []string{"probe inference failed", "method=", "url=", "platform=", "plugin="} {
		if strings.Contains(msg, banned) {
			t.Fatalf("probe error = %q, must not add synthetic %q", msg, banned)
		}
	}
}

func TestProbeInferencePluginDeclarativeErrorKeepsFullMessage(t *testing.T) {
	raw := "upstream business failure: quota exhausted " + strings.Repeat("detail-", 1024)
	host := &probeFakePluginHost{id: "simtest", result: pluginrt.ForwardResult{
		Status:           200,
		HasUpstreamError: true,
		UpstreamStatus:   429,
		UpstreamCode:     "rate_limited",
		UpstreamMessage:  raw,
	}}
	target := Target{
		PluginID:   "simtest",
		AccountRef: "acct-b",
		AccountID:  "acct-b",
		PlatformID: "simtest",
		Dialect:    dialect.DialectChat,
	}
	pipe := &Pipe{Host: host}
	res, err := pipe.ProbeInference(context.Background(), target, "sim-model", "hi", "", 16)
	if err == nil {
		t.Fatalf("ProbeInference err = nil, want plugin upstream failure")
	}
	if res.Status != http.StatusTooManyRequests {
		t.Fatalf("ProbeResult.Status = %d, want 429", res.Status)
	}
	if err.Error() != raw {
		t.Fatalf("probe error = %q, want raw plugin message %q", err.Error(), raw)
	}
}
