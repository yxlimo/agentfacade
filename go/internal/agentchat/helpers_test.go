package agentchat

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"agentfacade/internal/ir"
	"agentfacade/internal/store"
)

type fakeAdmin struct {
	mu      sync.Mutex
	info    map[string]ModelInfo
	servers []MCPServerView
	added   []MCPServerSpec
	updated []struct {
		id   string
		spec MCPServerSpec
	}
	deleted []string
	err     error
	// windows overrides the reported context window per model; absent means
	// "no window trait" so the compactor falls back to its default
	windows         map[string]int
	accounts        map[string][]MCPAccountView
	logins          map[string]LoginView
	loginView       LoginView
	loginCalls      int
	beginOrigin     string
	cancelledLogins []string
	platforms       []PlatformView
	errorGroups     UpstreamErrorListView
	platformCalls   int
	lastPlatformQ   string
	lastPlatformLim int
	errorCalls      int
	lastErrorQ      string
	lastErrorLim    int
	updateResult    PluginUpdateResult
	updateErr       error
	updateCalls     []string
	inferenceResult AccountInferenceResult
	inferenceErr    error
	inferenceSpecs  []AccountInferenceSpec
	lastErrorWindow string
	lastErrorStatus int32
}

func (f *fakeAdmin) ModelInfo(_ context.Context, model string) (ModelInfo, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return ModelInfo{}, f.err
	}
	if f.info != nil {
		if mi, ok := f.info[model]; ok {
			return mi, nil
		}
		return ModelInfo{Exists: false}, nil
	}
	switch model {
	case "missing-model":
		return ModelInfo{Exists: false}, nil
	case "no-tools-model":
		return ModelInfo{Exists: true, SupportsTools: false}, nil
	}
	return ModelInfo{Exists: true, SupportsTools: true}, nil
}

func (f *fakeAdmin) ContextWindow(_ context.Context, model string) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return 0, f.err
	}
	return f.windows[model], nil
}

func (f *fakeAdmin) ListMcpServers(_ context.Context) ([]MCPServerView, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return nil, f.err
	}
	return append([]MCPServerView(nil), f.servers...), nil
}

func (f *fakeAdmin) ListPlatforms(_ context.Context, query string, limit int) ([]PlatformView, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.platformCalls++
	f.lastPlatformQ = query
	f.lastPlatformLim = limit
	if f.err != nil {
		return nil, f.err
	}
	return append([]PlatformView(nil), f.platforms...), nil
}

func (f *fakeAdmin) ListUpstreamErrors(_ context.Context, query string, limit int, window string, status int32) (UpstreamErrorListView, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.errorCalls++
	f.lastErrorQ = query
	f.lastErrorLim = limit
	f.lastErrorWindow = window
	f.lastErrorStatus = status
	if f.err != nil {
		return UpstreamErrorListView{}, f.err
	}
	return f.errorGroups, nil
}
func (f *fakeAdmin) AddMcpServer(_ context.Context, spec MCPServerSpec) (MCPServerView, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.added = append(f.added, spec)
	if f.err != nil {
		return MCPServerView{}, f.err
	}
	return MCPServerView{ID: spec.ID, Label: spec.Label, URL: spec.URL, Enabled: true}, nil
}

func (f *fakeAdmin) UpdateMcpServer(_ context.Context, id string, spec MCPServerSpec) (MCPServerView, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.updated = append(f.updated, struct {
		id   string
		spec MCPServerSpec
	}{id, spec})
	if f.err != nil {
		return MCPServerView{}, f.err
	}
	return MCPServerView{ID: id, Label: spec.Label, URL: spec.URL, Enabled: true}, nil
}

func (f *fakeAdmin) DeleteMcpServer(_ context.Context, id string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.deleted = append(f.deleted, id)
	return f.err
}

func (f *fakeAdmin) ListMcpAccounts(_ context.Context, serverID string) ([]MCPAccountView, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return nil, f.err
	}
	return append([]MCPAccountView(nil), f.accounts[serverID]...), nil
}

func (f *fakeAdmin) AddMcpAccount(_ context.Context, serverID, alias string) (MCPAccountView, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return MCPAccountView{}, f.err
	}
	view := MCPAccountView{ID: "acct-new", Platform: serverID, Alias: alias, Enabled: true, CredentialStatus: "missing"}
	if f.accounts == nil {
		f.accounts = map[string][]MCPAccountView{}
	}
	f.accounts[serverID] = append(f.accounts[serverID], view)
	return view, nil
}

func (f *fakeAdmin) BeginLogin(_ context.Context, upstreamID, accountID, origin string) (LoginView, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return LoginView{}, f.err
	}
	f.loginCalls++
	f.beginOrigin = origin
	view := f.loginView
	if view.LoginID == "" {
		view = LoginView{OK: true, LoginID: "login-1", UpstreamID: upstreamID, AccountID: accountID, Status: "pending", AuthorizationURL: "https://auth.example/authorize?state=s"}
	}
	if f.logins == nil {
		f.logins = map[string]LoginView{}
	}
	f.logins[view.LoginID] = view
	return view, nil
}

func (f *fakeAdmin) GetLoginStatus(_ context.Context, loginID string) (LoginView, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return LoginView{}, f.err
	}
	if view, ok := f.logins[loginID]; ok {
		return view, nil
	}
	return LoginView{OK: true, LoginID: loginID, Status: "pending"}, nil
}

func (f *fakeAdmin) CancelLogin(_ context.Context, loginID string) (bool, string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return false, "", f.err
	}
	f.cancelledLogins = append(f.cancelledLogins, loginID)
	return true, "cancelled", nil
}

func (f *fakeAdmin) UpdatePluginFromGit(_ context.Context, pluginID string) (PluginUpdateResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.updateCalls = append(f.updateCalls, pluginID)
	res := f.updateResult
	if res.PluginID == "" {
		res.PluginID = pluginID
	}
	return res, f.updateErr
}

func (f *fakeAdmin) TestAccountInference(_ context.Context, spec AccountInferenceSpec) (AccountInferenceResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.inferenceSpecs = append(f.inferenceSpecs, spec)
	res := f.inferenceResult
	if res.Model == "" {
		res.Model = spec.Model
	}
	return res, f.inferenceErr
}

type fakeStore struct {
	mu      sync.Mutex
	servers []store.McpServerRow
	err     error
}

func (f *fakeStore) ListMcpServers(_ context.Context) ([]store.McpServerRow, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return nil, f.err
	}
	return append([]store.McpServerRow(nil), f.servers...), nil
}

func (f *fakeStore) setServers(servers []store.McpServerRow) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.servers = append([]store.McpServerRow(nil), servers...)
}

type fakeWeb struct {
	searchAvailable bool
	fetchAvailable  bool
	searchFn        func(ctx context.Context, args json.RawMessage) (string, bool)
	fetchFn         func(ctx context.Context, args json.RawMessage) (string, bool)
	searchCalls     atomic.Int32
	fetchCalls      atomic.Int32
}

func (f *fakeWeb) SearchAvailable(context.Context) bool { return f != nil && f.searchAvailable }
func (f *fakeWeb) FetchAvailable(context.Context) bool  { return f != nil && f.fetchAvailable }
func (f *fakeWeb) Search(ctx context.Context, args json.RawMessage) (string, bool) {
	f.searchCalls.Add(1)
	if f.searchFn != nil {
		return f.searchFn(ctx, args)
	}
	return "search-result", false
}
func (f *fakeWeb) Fetch(ctx context.Context, args json.RawMessage) (string, bool) {
	f.fetchCalls.Add(1)
	if f.fetchFn != nil {
		return f.fetchFn(ctx, args)
	}
	return "fetch-result", false
}

type modelCall struct {
	model   string
	body    []byte
	headers map[string][]string
}

type fakeModel struct {
	mu      sync.Mutex
	calls   []modelCall
	sawCtx  []context.Context
	fn      func(ctx context.Context, call int, body []byte, headers map[string][]string, sink func(ir.Event) error) error
	started chan int
}

func (m *fakeModel) StreamChat(ctx context.Context, model string, body []byte, headers map[string][]string, sink func(ir.Event) error) error {
	m.mu.Lock()
	m.calls = append(m.calls, modelCall{model: model, body: append([]byte(nil), body...), headers: cloneHeaders(headers)})
	m.sawCtx = append(m.sawCtx, ctx)
	call := len(m.calls)
	m.mu.Unlock()
	if m.started != nil {
		select {
		case m.started <- call:
		default:
		}
	}
	if m.fn != nil {
		return m.fn(ctx, call, body, headers, sink)
	}
	return sink(ir.Event{Kind: ir.KText, Text: "ok"})
}

func (m *fakeModel) callBodies() [][]byte {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([][]byte, 0, len(m.calls))
	for _, c := range m.calls {
		out = append(out, append([]byte(nil), c.body...))
	}
	return out
}

func (m *fakeModel) callCount() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.calls)
}

func (m *fakeModel) headersOfCall(i int) http.Header {
	m.mu.Lock()
	defer m.mu.Unlock()
	if i < 0 || i >= len(m.calls) {
		return nil
	}
	return http.Header(cloneHeaders(m.calls[i].headers))
}

func cloneHeaders(in map[string][]string) map[string][]string {
	out := make(map[string][]string, len(in))
	for k, v := range in {
		out[k] = append([]string(nil), v...)
	}
	return out
}

type sseEvent struct {
	Name string
	Data map[string]any
	Raw  json.RawMessage
}

func parseSSE(t *testing.T, body []byte) []sseEvent {
	t.Helper()
	var out []sseEvent
	normalized := strings.ReplaceAll(string(body), "\r\n", "\n")
	for _, block := range strings.Split(normalized, "\n\n") {
		block = strings.TrimSpace(block)
		if block == "" {
			continue
		}
		var name string
		var dataLines []string
		for _, line := range strings.Split(block, "\n") {
			if strings.HasPrefix(line, "event:") {
				name = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
			}
			if strings.HasPrefix(line, "data:") {
				dataLines = append(dataLines, strings.TrimSpace(strings.TrimPrefix(line, "data:")))
			}
		}
		if name == "" && len(dataLines) == 0 {
			continue
		}
		raw := strings.Join(dataLines, "\n")
		ev := sseEvent{Name: name, Raw: json.RawMessage(raw)}
		if raw != "" {
			var m map[string]any
			if err := json.Unmarshal([]byte(raw), &m); err != nil {
				t.Fatalf("event %q data is not JSON object: %q: %v", name, raw, err)
			}
			ev.Data = m
		}
		out = append(out, ev)
	}
	return out
}

func eventNames(events []sseEvent) []string {
	out := make([]string, 0, len(events))
	for _, ev := range events {
		out = append(out, ev.Name)
	}
	return out
}

func eventsOf(events []sseEvent, name string) []sseEvent {
	var out []sseEvent
	for _, ev := range events {
		if ev.Name == name {
			out = append(out, ev)
		}
	}
	return out
}

func jsonBody(t *testing.T, v any) []byte {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	return b
}

type chatStreamResult struct {
	status int
	header http.Header
	body   []byte
	events []sseEvent
}

func postChat(t *testing.T, svc *Service, reqBody any, headers map[string]string) chatStreamResult {
	t.Helper()
	srv := httptest.NewServer(svc)
	t.Cleanup(srv.Close)
	var payload []byte
	switch v := reqBody.(type) {
	case []byte:
		payload = v
	case string:
		payload = []byte(v)
	default:
		payload = jsonBody(t, reqBody)
	}
	req, err := http.NewRequest(http.MethodPost, srv.URL+"/admin/chat/stream", bytes.NewReader(payload))
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("post chat: %v", err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	res := chatStreamResult{status: resp.StatusCode, header: resp.Header.Clone(), body: body}
	if strings.HasPrefix(resp.Header.Get("Content-Type"), "text/event-stream") {
		res.events = parseSSE(t, body)
	}
	return res
}

func textDeltaSink(sink func(ir.Event) error, text string) error {
	if err := sink(ir.Event{Kind: ir.KText, Text: text}); err != nil {
		return err
	}
	return sink(ir.Event{Kind: ir.KStop, Stop: "stop"})
}

type testLogBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *testLogBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *testLogBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func newTestLogger() (*slog.Logger, *testLogBuffer) {
	buf := &testLogBuffer{}
	return slog.New(slog.NewTextHandler(buf, &slog.HandlerOptions{Level: slog.LevelDebug})), buf
}

func toolCallEvent(id, name, args string) []ir.Event {
	return []ir.Event{
		{Kind: ir.KToolStart, ID: id, Name: name},
		{Kind: ir.KToolArgs, ID: id, Text: args},
	}
}

func lastEventOf(events []sseEvent, name string) (sseEvent, bool) {
	var found sseEvent
	ok := false
	for _, ev := range events {
		if ev.Name == name {
			found = ev
			ok = true
		}
	}
	return found, ok
}

func mustJSONString(t *testing.T, raw json.RawMessage) string {
	t.Helper()
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		return string(raw)
	}
	return s
}

func waitFor(t *testing.T, timeout time.Duration, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("condition not met within %v", timeout)
}
