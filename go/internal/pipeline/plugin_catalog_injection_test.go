package pipeline

import (
	"context"
	"encoding/json"
	"io"
	"strings"
	"testing"

	"agentfacade/internal/dialect"
	"agentfacade/internal/ir"
	"agentfacade/internal/pluginrt"
)

// The handle contract replaced the old reqJSON payload (which carried
// host-injected catalogModel/catalogMaxOutput extras): call.body is the
// standard dialect request object, and call.modelId always equals
// body.model. These tests pin that shape at the pipeline seam.

type catalogCaptureHost struct {
	id   string
	call pluginrt.HandleCall
}

func (h *catalogCaptureHost) HasHook(pluginID, hook string) bool {
	return pluginID == h.id && hook == "handle"
}

func (h *catalogCaptureHost) List() []pluginrt.Plugin {
	return []pluginrt.Plugin{{
		State: pluginrt.StateActive,
		Manifest: pluginrt.Manifest{ID: h.id, Platforms: []pluginrt.PlatformEntry{{
			Kind: "hostkind", DefaultBaseURL: "http://plugin-upstream.example/v1",
		}}},
	}}
}

func (h *catalogCaptureHost) CallHandle(_ context.Context, _ string, call pluginrt.HandleCall) (*pluginrt.HandleResult, error) {
	h.call = call
	return &pluginrt.HandleResult{
		Status:  200,
		Headers: map[string]string{},
		Kind:    pluginrt.BodyObject,
		Body:    io.NopCloser(strings.NewReader(`{"choices":[{"message":{"content":"ok"}}]}`)),
	}, nil
}

func TestPluginHandleCallBodyIsStandardDialectWithModelStamp(t *testing.T) {
	host := &catalogCaptureHost{id: "host-plugin"}
	pipe := &Pipe{
		Host:     host,
		Upstream: Upstream{Base: "http://plugin-upstream.example/v1", Dialect: dialect.DialectChat},
	}
	body := []byte(`{"model":"host-a","messages":[{"role":"user","content":"hi"}]}`)

	_, evs, _, err := pipe.ForwardViaPlugin(context.Background(), dialect.DialectChat, body, "host-plugin", "host-acct")
	if err != nil {
		t.Fatalf("ForwardViaPlugin: %v", err)
	}
	if host.call.ModelID != "host-a" {
		t.Fatalf("call.modelId = %q, want host-a", host.call.ModelID)
	}
	if host.call.Dialect != "chat" {
		t.Fatalf("call.dialect = %q, want chat", host.call.Dialect)
	}
	var wire struct {
		Model    string `json:"model"`
		Messages []struct {
			Role    string `json:"role"`
			Content string `json:"content"`
		} `json:"messages"`
	}
	if err := json.Unmarshal(host.call.Body, &wire); err != nil {
		t.Fatalf("call.body is not the standard chat object: %v (body %s)", err, host.call.Body)
	}
	if wire.Model != host.call.ModelID {
		t.Fatalf("body.model = %q, call.modelId = %q, want equal", wire.Model, host.call.ModelID)
	}
	if len(wire.Messages) != 1 || wire.Messages[0].Content != "hi" {
		t.Fatalf("body.messages = %+v, want the client's user turn", wire.Messages)
	}
	// The old payload extras are gone from the standard body.
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(host.call.Body, &raw); err != nil {
		t.Fatal(err)
	}
	for _, extra := range []string{"catalogModel", "catalogMaxOutput", "accountRef", "input"} {
		if _, ok := raw[extra]; ok {
			t.Fatalf("call.body carries legacy extra %q: %s", extra, host.call.Body)
		}
	}
	foundText := false
	for _, ev := range evs {
		if ev.Text == "ok" {
			foundText = true
		}
	}
	if !foundText {
		t.Fatalf("events = %+v, want the decoded ok text", evs)
	}
}

func TestPluginHandleStreamAlsoStampsModel(t *testing.T) {
	host := &catalogCaptureHost{id: "host-plugin"}
	pipe := &Pipe{
		Host:     host,
		Upstream: Upstream{Base: "http://plugin-upstream.example/v1", Dialect: dialect.DialectChat},
	}
	body := []byte(`{"model":"host-a","messages":[{"role":"user","content":"hi"}],"stream":true}`)

	_, _, err := pipe.ForwardStreamViaPlugin(context.Background(), dialect.DialectChat, body, "host-plugin", "host-acct", func(ir.Event) error { return nil })
	if err != nil {
		t.Fatalf("ForwardStreamViaPlugin: %v", err)
	}
	var wire struct {
		Model string `json:"model"`
	}
	if err := json.Unmarshal(host.call.Body, &wire); err != nil {
		t.Fatalf("call.body: %v", err)
	}
	if wire.Model != "host-a" || host.call.ModelID != "host-a" {
		t.Fatalf("model stamp = body %q / call %q, want host-a/host-a", wire.Model, host.call.ModelID)
	}
}
