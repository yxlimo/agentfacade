package pipeline

import (
	"context"
	"encoding/json"
	"io"
	"testing"

	"agentfacade/internal/dialect"
	"agentfacade/internal/ir"
	"agentfacade/internal/pluginrt"
)

// plugin_catalog_injection_test.go — before calling plugin forward /
// forwardStream the host resolves the current model in its own catalogue and
// injects catalogModel and catalogMaxOutput into the request payload

type catalogCaptureHost struct {
	id      string
	reqJSON []byte
}

func (h *catalogCaptureHost) HasHook(pluginID, hook string) bool {
	return pluginID == h.id && (hook == "forward" || hook == "forwardStream")
}

func (h *catalogCaptureHost) List() []pluginrt.Plugin {
	return []pluginrt.Plugin{{
		State: pluginrt.StateActive,
		Manifest: pluginrt.Manifest{ID: h.id, Platforms: []pluginrt.PlatformEntry{{
			Kind: "hostkind", DefaultBaseURL: "http://plugin-upstream.example/v1",
		}}},
	}}
}

func (h *catalogCaptureHost) CallStream(_ context.Context, _ string, reqJSON []byte, _ io.Reader, _ func(ir.Event) error) error {
	h.reqJSON = reqJSON
	return nil
}

func (h *catalogCaptureHost) CallForward(ctx context.Context, pluginID string, reqJSON []byte, sink func(ir.Event) error) (int, error) {
	res, err := h.CallForwardResult(ctx, pluginID, reqJSON, sink)
	return res.Status, err
}

func (h *catalogCaptureHost) CallForwardResult(_ context.Context, _ string, reqJSON []byte, _ func(ir.Event) error) (pluginrt.ForwardResult, error) {
	h.reqJSON = reqJSON
	return pluginrt.ForwardResult{Status: 200}, nil
}

const injectedCatalogModel = `{"id":"host-a","displayName":"Host A","contextWindow":200000,"maxOutputTokens":65536,"reasoning":true,"toolCall":true,"credits":1.5,"billing":{"mode":"multiplier","credits":1.5},"modalitiesInput":["text","image"],"modalitiesOutput":["text"]}`

func TestPluginForwardInjectsHostCatalogModelAndMaxOutput(t *testing.T) {
	host := &catalogCaptureHost{id: "host-plugin"}
	var seenModel string
	pipe := &Pipe{
		Host:     host,
		Upstream: Upstream{Base: "http://plugin-upstream.example/v1", Dialect: dialect.DialectChat},
		CatalogModel: func(_ context.Context, pluginID, accountRef, model string) (json.RawMessage, *int64) {
			seenModel = model
			if pluginID != "host-plugin" || accountRef != "host-acct" || model != "host-a" {
				t.Fatalf("resolver args = %q/%q/%q, want host-plugin/host-acct/host-a", pluginID, accountRef, model)
			}
			maxOut := int64(65536)
			return json.RawMessage(injectedCatalogModel), &maxOut
		},
	}
	body := []byte(`{"model":"host-a","messages":[{"role":"user","content":"hi"}]}`)

	status, _, _, err := pipe.ForwardViaPlugin(context.Background(), dialect.DialectChat, body, "host-plugin", "host-acct")
	if err != nil || status != 200 {
		t.Fatalf("ForwardViaPlugin = %d err=%v", status, err)
	}
	if seenModel != "host-a" {
		t.Fatalf("resolver saw model %q, want host-a", seenModel)
	}
	var got struct {
		CatalogModel     map[string]any `json:"catalogModel"`
		CatalogMaxOutput *int64         `json:"catalogMaxOutput"`
	}
	if err := json.Unmarshal(host.reqJSON, &got); err != nil {
		t.Fatalf("unmarshal forward reqJSON: %v", err)
	}
	if got.CatalogMaxOutput == nil || *got.CatalogMaxOutput != 65536 {
		t.Fatalf("catalogMaxOutput = %v, want 65536 (payload %s)", got.CatalogMaxOutput, host.reqJSON)
	}
	if got.CatalogModel["id"] != "host-a" || got.CatalogModel["displayName"] != "Host A" ||
		got.CatalogModel["maxOutputTokens"] != float64(65536) || got.CatalogModel["credits"] != 1.5 {
		t.Fatalf("catalogModel = %+v, want full injected catalogue entry", got.CatalogModel)
	}

	// Streaming path injects the same fields through pluginRequestJSON
	_, _, err = pipe.ForwardStreamViaPlugin(context.Background(), dialect.DialectChat, body, "host-plugin", "host-acct", func(ir.Event) error { return nil })
	if err != nil {
		t.Fatalf("ForwardStreamViaPlugin: %v", err)
	}
	if err := json.Unmarshal(host.reqJSON, &got); err != nil {
		t.Fatalf("unmarshal stream reqJSON: %v", err)
	}
	if got.CatalogMaxOutput == nil || *got.CatalogMaxOutput != 65536 || got.CatalogModel["id"] != "host-a" {
		t.Fatalf("stream injection = %+v, want catalogModel and catalogMaxOutput", got)
	}
}

func TestPluginForwardWithoutResolverKeepsLegacyPayload(t *testing.T) {
	host := &catalogCaptureHost{id: "host-plugin"}
	pipe := &Pipe{
		Host:     host,
		Upstream: Upstream{Base: "http://plugin-upstream.example/v1", Dialect: dialect.DialectChat},
	}
	body := []byte(`{"model":"host-a","messages":[{"role":"user","content":"hi"}]}`)
	if _, _, _, err := pipe.ForwardViaPlugin(context.Background(), dialect.DialectChat, body, "host-plugin", "host-acct"); err != nil {
		t.Fatalf("ForwardViaPlugin: %v", err)
	}
	var got map[string]any
	if err := json.Unmarshal(host.reqJSON, &got); err != nil {
		t.Fatalf("unmarshal reqJSON: %v", err)
	}
	if _, ok := got["catalogModel"]; ok {
		t.Fatalf("unwanted catalogModel in legacy payload: %s", host.reqJSON)
	}
	if _, ok := got["catalogMaxOutput"]; ok {
		t.Fatalf("unwanted catalogMaxOutput in legacy payload: %s", host.reqJSON)
	}
}
