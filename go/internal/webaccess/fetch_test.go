package webaccess

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func parseIPForTest(raw string) net.IP {
	return net.ParseIP(raw)
}

type fetchHarness struct {
	server    *httptest.Server
	secretHit *int32
	loop7Hit  *int32
	addr      string
}

func newFetchServer(t *testing.T) *fetchHarness {
	t.Helper()
	h := &fetchHarness{secretHit: new(int32), loop7Hit: new(int32)}
	mux := http.NewServeMux()
	articleBody := "<html><head><title>Readable Title</title></head><body>" +
		"<script>alert('noise')</script>" +
		"<article><h1>Readable Title</h1><p>" +
		strings.Repeat("This is a long paragraph containing MARKER-PHRASE for readability extraction. ", 12) +
		"</p><p>See <a href=\"https://example.com/ref\">reference link</a>.</p></article></body></html>"
	mux.HandleFunc("/article", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		_, _ = w.Write([]byte(articleBody))
	})
	mux.HandleFunc("/text", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		_, _ = w.Write([]byte("first line title\nsecond line body"))
	})
	mux.HandleFunc("/json", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"n":1}`))
	})
	mux.HandleFunc("/binary", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/octet-stream")
		_, _ = w.Write([]byte{0x00, 0x01, 0xff})
	})
	mux.HandleFunc("/png", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write([]byte("\x89PNG\r\n"))
	})
	mux.HandleFunc("/pdf", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/pdf")
		_, _ = w.Write([]byte("%PDF-1.4 fake"))
	})
	mux.HandleFunc("/notfound", func(w http.ResponseWriter, r *http.Request) {
		http.NotFound(w, r)
	})
	mux.HandleFunc("/big", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain")
		_, _ = w.Write([]byte(strings.Repeat("x", 6000)))
	})
	mux.HandleFunc("/slow", func(w http.ResponseWriter, r *http.Request) {
		time.Sleep(300 * time.Millisecond)
		w.Header().Set("Content-Type", "text/plain")
		_, _ = w.Write([]byte("slow body"))
	})
	mux.HandleFunc("/secret", func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(h.secretHit, 1)
		w.Header().Set("Content-Type", "text/plain")
		_, _ = w.Write([]byte("SECRET_REACHED"))
	})
	mux.HandleFunc("/redir-internal", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://127.0.0.1/secret", http.StatusFound)
	})
	mux.HandleFunc("/redir-localhost", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://localhost/secret", http.StatusFound)
	})
	mux.HandleFunc("/redir-public", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://public.test/article", http.StatusFound)
	})
	for i := 1; i <= 6; i++ {
		next := i + 1
		mux.HandleFunc(fmt.Sprintf("/loop/%d", i), func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, fmt.Sprintf("/loop/%d", next), http.StatusFound)
		})
	}
	mux.HandleFunc("/loop/7", func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(h.loop7Hit, 1)
		w.WriteHeader(http.StatusOK)
	})
	h.server = httptest.NewServer(mux)
	h.addr = h.server.Listener.Addr().String()
	t.Cleanup(h.server.Close)
	return h
}

func testLookupIP(_ context.Context, host string) ([]net.IP, error) {
	switch normalizeHostname(host) {
	case "evil.test":
		return []net.IP{net.ParseIP("10.0.0.5")}, nil // privacy:allow — synthetic test fixture
	case "mixed.test":
		return []net.IP{net.ParseIP("93.184.216.34"), net.ParseIP("127.0.0.1")}, nil
	case "badlookup.test":
		return nil, errors.New("dns boom")
	}
	if strings.HasSuffix(normalizeHostname(host), ".test") {
		return []net.IP{net.ParseIP("93.184.216.34")}, nil
	}
	return nil, fmt.Errorf("unexpected lookup for %s", host)
}

func testDialContext(addr string) func(context.Context, string, string) (net.Conn, error) {
	dialer := &net.Dialer{Timeout: 2 * time.Second}
	return func(ctx context.Context, network, ignored string) (net.Conn, error) {
		return dialer.DialContext(ctx, network, addr)
	}
}

func newFetchTestService(t *testing.T, h *fetchHarness, extra MapConfig) *Service {
	t.Helper()
	cfg := MapConfig{
		KeyFetchEnabled:   "true",
		KeyFetchProviders: "http",
		KeyFetchTimeoutMS: "5000",
		KeyFetchMaxBytes:  "4096",
	}
	for k, v := range extra {
		cfg[k] = v
	}
	return newTestService(t, cfg, Options{
		LookupIP:    testLookupIP,
		DialContext: testDialContext(h.addr),
	})
}

func TestFetchSwitchModesAndValidation(t *testing.T) {
	ctx := context.Background()
	// The legacy MCP_WEB_FETCH_ENABLED switch no longer gates fetch at
	// all: with no configuration the default http provider is available
	// and a fetch attempt reaches the provider instead of answering
	// "disabled" (the lookup failure below is expected offline-style)
	disabled := newTestService(t, MapConfig{}, Options{})
	if !disabled.FetchAvailable(ctx) {
		t.Fatalf("fetch should be available by default (http provider) regardless of the legacy switch")
	}
	res := disabled.Fetch(ctx, FetchParams{URL: "http://public.test/text"})
	if strings.Contains(res.Error, KeyFetchEnabled) || strings.Contains(res.Error, "disabled") {
		t.Fatalf("fetch must not be refused by the legacy MCP switch, got isError=%v error=%q", res.IsError, res.Error)
	}
	resTool := disabled.FetchTool(ctx, []byte(`{"url":"http://public.test/text"}`))
	if strings.Contains(resTool.Error, KeyFetchEnabled) || strings.Contains(resTool.Error, "disabled") {
		t.Fatalf("FetchTool must not be refused by the legacy MCP switch, got %q", resTool.Error)
	}

	defaultProviders := newTestService(t, MapConfig{KeyFetchEnabled: "true"}, Options{})
	if !defaultProviders.FetchAvailable(ctx) {
		t.Fatalf("fetch should default to the built-in http provider when enabled")
	}
	unsupported := newTestService(t, MapConfig{KeyFetchEnabled: "true", KeyFetchProviders: "crawl4ai"}, Options{})
	if unsupported.FetchAvailable(ctx) {
		t.Fatalf("unimplemented provider must not report available")
	}
	resUnsupported := unsupported.Fetch(ctx, FetchParams{URL: "http://public.test/text"})
	if !resUnsupported.IsError || !strings.Contains(resUnsupported.Error, "crawl4ai") || !strings.Contains(resUnsupported.Error, "not implemented") {
		t.Fatalf("expected not-implemented provider error, got %q", resUnsupported.Error)
	}

	svc := newTestService(t, MapConfig{KeyFetchEnabled: "true", KeyFetchProviders: "http"}, Options{})
	if !svc.FetchAvailable(ctx) {
		t.Fatalf("http provider should be available with fetch enabled")
	}
	cases := []struct {
		name   string
		params FetchParams
		want   string
	}{
		{"answer mode", FetchParams{URL: "http://public.test/text", Mode: "answer"}, "not supported"},
		{"extract mode", FetchParams{URL: "http://public.test/text", Mode: "extract"}, "not supported"},
		{"bad mode", FetchParams{URL: "http://public.test/text", Mode: "weird"}, "readable"},
		{"raw forceClone", FetchParams{URL: "http://public.test/text", Mode: "raw", ForceClone: true}, "cannot be combined"},
		{"no url", FetchParams{}, "No URL provided"},
	}
	for _, tc := range cases {
		r := svc.Fetch(ctx, tc.params)
		if !r.IsError || !strings.Contains(r.Error, tc.want) {
			t.Fatalf("%s: expected error containing %q, got isError=%v error=%q", tc.name, tc.want, r.IsError, r.Error)
		}
	}
	badTool := svc.FetchTool(ctx, []byte(`not json`))

	if !badTool.IsError || !strings.Contains(badTool.Error, "Invalid web_fetch arguments") {
		t.Fatalf("expected invalid args error, got %q", badTool.Error)
	}
}

// TestFetchIgnoresLegacyMCPSwitch pins the decoupling: with
// MCP_WEB_FETCH_ENABLED=false the independent web_fetch path (chat and
// POST /v1/web/fetch) still fetches through the default http provider
func TestFetchIgnoresLegacyMCPSwitch(t *testing.T) {
	ctx := context.Background()
	h := newFetchServer(t)
	svc := newFetchTestService(t, h, MapConfig{KeyFetchEnabled: "false"})
	if !svc.FetchAvailable(ctx) {
		t.Fatal("fetch must report available with the legacy switch off")
	}
	res := svc.Fetch(ctx, FetchParams{URL: "http://public.test/text"})
	if res.IsError {
		t.Fatalf("fetch with legacy switch off failed: %s", res.Error)
	}
	if got := res.StructuredContent.URLs[0].Content; got != "first line title\nsecond line body" {
		t.Fatalf("unexpected fetched content: %q", got)
	}
}

func TestFetchHTTPReadableRawErrorsAndRedirects(t *testing.T) {
	ctx := context.Background()
	h := newFetchServer(t)
	svc := newFetchTestService(t, h, nil)

	res := svc.Fetch(ctx, FetchParams{URL: "http://public.test/article"})
	if res.IsError {
		t.Fatalf("readable fetch failed: %s (%s)", res.Error, fetchText(res))
	}
	if res.StructuredContent == nil || len(res.StructuredContent.URLs) != 1 {
		t.Fatalf("unexpected structured content: %+v", res.StructuredContent)
	}
	if res.StructuredContent.ResponseID == nil || *res.StructuredContent.ResponseID == "" {
		t.Fatalf("responseId should be populated")
	}
	entry := res.StructuredContent.URLs[0]
	if entry.URL != "http://public.test/article" || entry.Title != "Readable Title" || entry.Status != 200 || entry.MimeType != "text/html" {
		t.Fatalf("unexpected readable entry: %+v", entry)
	}
	if entry.Error != nil {
		t.Fatalf("unexpected entry error: %v", *entry.Error)
	}
	if entry.Duration < 0 || entry.Duration > 4000 {
		t.Fatalf("unexpected duration: %d", entry.Duration)
	}
	for _, want := range []string{"MARKER-PHRASE", "reference link", "example.com/ref"} {
		if !strings.Contains(entry.Content, want) {
			t.Fatalf("readable content missing %q: %q", want, entry.Content)
		}
	}
	if strings.Contains(entry.Content, "alert('noise')") {
		t.Fatalf("script noise should be stripped from readable content: %q", entry.Content)
	}
	if !strings.Contains(fetchText(res), "MARKER-PHRASE") {
		t.Fatalf("text content should include readable body: %q", fetchText(res))
	}

	resRaw := svc.Fetch(ctx, FetchParams{URL: "http://public.test/text", Mode: "raw"})
	if resRaw.IsError {
		t.Fatalf("raw text fetch failed: %s", resRaw.Error)
	}
	rawEntry := resRaw.StructuredContent.URLs[0]
	if rawEntry.Content != "first line title\nsecond line body" || rawEntry.Title != "first line title" {
		t.Fatalf("unexpected raw entry: %+v", rawEntry)
	}

	resReadableText := svc.Fetch(ctx, FetchParams{URL: "http://public.test/text"})
	if resReadableText.IsError {
		t.Fatalf("readable text fetch failed: %s", resReadableText.Error)
	}
	if got := resReadableText.StructuredContent.URLs[0]; got.Content != "first line title\nsecond line body" || got.Title != "first line title" {
		t.Fatalf("unexpected readable text entry: %+v", got)
	}

	resJSON := svc.Fetch(ctx, FetchParams{URL: "http://public.test/json", Mode: "raw"})
	if resJSON.IsError || resJSON.StructuredContent.URLs[0].Content != `{"ok":true,"n":1}` {
		t.Fatalf("raw JSON fetch failed: isError=%v error=%q content=%q", resJSON.IsError, resJSON.Error, jsonContent(resJSON))
	}

	cases := []struct {
		name   string
		params FetchParams
		want   string
	}{
		{"raw binary", FetchParams{URL: "http://public.test/png", Mode: "raw"}, "Unsupported content type in raw mode: image/png"},
		{"readable pdf", FetchParams{URL: "http://public.test/pdf"}, "Unsupported content type: application/pdf"},
		{"readable binary", FetchParams{URL: "http://public.test/binary"}, "Unsupported content type: application/octet-stream"},
		{"404 readable", FetchParams{URL: "http://public.test/notfound"}, "HTTP 404"},
		{"404 raw", FetchParams{URL: "http://public.test/notfound", Mode: "raw"}, "HTTP 404"},
		{"too large", FetchParams{URL: "http://public.test/big"}, "Response too large"},
		{"redirect public", FetchParams{URL: "http://public.test/redir-public"}, ""},
		{"redirect internal", FetchParams{URL: "http://public.test/redir-internal"}, "Blocked internal address"},
		{"redirect localhost", FetchParams{URL: "http://public.test/redir-localhost"}, "Blocked internal hostname"},
		{"redirect loop", FetchParams{URL: "http://public.test/loop/1"}, "Too many redirects"},
	}
	for _, tc := range cases {
		r := svc.Fetch(ctx, tc.params)
		if tc.want == "" {
			if r.IsError {
				t.Fatalf("%s: unexpected error: %s", tc.name, r.Error)
			}
			if got := r.StructuredContent.URLs[0]; got.Title != "Readable Title" || !strings.Contains(got.Content, "MARKER-PHRASE") {
				t.Fatalf("%s: redirect target not extracted: %+v", tc.name, got)
			}
			continue
		}
		if !r.IsError || !strings.Contains(r.Error, tc.want) {
			t.Fatalf("%s: expected error containing %q, got isError=%v error=%q", tc.name, tc.want, r.IsError, r.Error)
		}
	}
	if atomic.LoadInt32(h.secretHit) != 0 {
		t.Fatalf("internal redirect target was requested %d times", atomic.LoadInt32(h.secretHit))
	}
	if atomic.LoadInt32(h.loop7Hit) != 0 {
		t.Fatalf("redirect chain exceeded budget and hit loop/7")
	}

	slowCfg := newFetchTestService(t, h, MapConfig{KeyFetchTimeoutMS: "50"})
	start := time.Now()
	slowRes := slowCfg.Fetch(ctx, FetchParams{URL: "http://public.test/slow"})
	elapsed := time.Since(start)
	if !slowRes.IsError || !strings.Contains(slowRes.Error, "timed out") {
		t.Fatalf("expected timeout error, got isError=%v error=%q", slowRes.IsError, slowRes.Error)
	}
	if elapsed > 2*time.Second {
		t.Fatalf("timeout took too long: %v", elapsed)
	}
}

func TestFetchSSRFValidationTable(t *testing.T) {
	ctx := context.Background()
	h := newFetchServer(t)
	svc := newFetchTestService(t, h, nil)
	cases := []struct {
		url  string
		want string
	}{
		{"", "No URL provided"},
		{"ftp://public.test/x", "Only HTTP and HTTPS"},
		{"file:///etc/passwd", "Only HTTP and HTTPS"},
		{"http://127.0.0.1:8080/secret", "Blocked internal address for 127.0.0.1"},
		{"http://localhost/secret", "Blocked internal hostname: localhost"},
		{"http://foo.localhost/secret", "Blocked internal hostname: foo.localhost"},
		{"http://[::1]/secret", "Blocked internal address for ::1"},
		{"http://169.254.169.254/latest/meta-data", "Blocked internal address for 169.254.169.254"},
		{"http://10.0.0.1/", "Blocked internal address"},    // privacy:allow — synthetic test fixture
		{"http://172.16.0.1/", "Blocked internal address"},  // privacy:allow — synthetic test fixture
		{"http://192.168.1.1/", "Blocked internal address"}, // privacy:allow — synthetic test fixture
		{"http://100.64.0.1/", "Blocked internal address"},
		{"http://0.0.0.0/", "Blocked internal address"},
		{"http://[fe80::1]/", "Blocked internal address"},
		{"http://[fc00::1]/", "Blocked internal address"},
		{"http://evil.test/", "Blocked internal address for evil.test: 10.0.0.5"}, // privacy:allow — synthetic test fixture
		{"http://mixed.test/", "Blocked internal address for mixed.test: 127.0.0.1"},
		{"http://badlookup.test/", "Failed to resolve badlookup.test: dns boom"},
	}
	for _, tc := range cases {
		res := svc.Fetch(ctx, FetchParams{URL: tc.url})
		if !res.IsError || !strings.Contains(res.Error, tc.want) {
			t.Fatalf("url %q: expected error containing %q, got isError=%v error=%q", tc.url, tc.want, res.IsError, res.Error)
		}
		if res.StructuredContent != nil && len(res.StructuredContent.URLs) > 0 && res.StructuredContent.URLs[0].Error == nil {
			t.Fatalf("url %q: structured error missing", tc.url)
		}
	}
	if atomic.LoadInt32(h.secretHit) != 0 {
		t.Fatalf("blocked URL reached local server")
	}
}

func TestFetchMultiURLPartialFailureDedupeAndTool(t *testing.T) {
	ctx := context.Background()
	h := newFetchServer(t)
	svc := newFetchTestService(t, h, nil)

	res := svc.Fetch(ctx, FetchParams{
		URLs: []string{"http://public.test/text", "http://127.0.0.1/secret", "http://public.test/text"},
	})
	if res.IsError {
		t.Fatalf("partial failure should not be a tool error: %s", res.Error)
	}
	if len(res.StructuredContent.URLs) != 2 {
		t.Fatalf("expected deduped 2 URLs, got %d", len(res.StructuredContent.URLs))
	}
	first := res.StructuredContent.URLs[0]
	second := res.StructuredContent.URLs[1]
	if first.Error != nil || first.Content != "first line title\nsecond line body" {
		t.Fatalf("unexpected first entry: %+v", first)
	}
	if second.Error == nil || !strings.Contains(*second.Error, "Blocked internal address") {
		t.Fatalf("expected second entry error, got %+v", second)
	}
	text := fetchText(res)
	if !strings.Contains(text, "first line title") || !strings.Contains(text, "http://127.0.0.1/secret") || !strings.Contains(text, "Error:") {
		t.Fatalf("unexpected multi text output: %q", text)
	}

	allFail := svc.Fetch(ctx, FetchParams{URLs: []string{"http://127.0.0.1/a", "http://localhost/b"}})
	if !allFail.IsError || !strings.Contains(allFail.Error, "Blocked internal address") || !strings.Contains(allFail.Error, "Blocked internal hostname") {
		t.Fatalf("all-failed multi should error with both reasons: isError=%v error=%q", allFail.IsError, allFail.Error)
	}
	if len(allFail.StructuredContent.URLs) != 2 || allFail.StructuredContent.URLs[0].Error == nil || allFail.StructuredContent.URLs[1].Error == nil {
		t.Fatalf("all-failed multi should keep per-URL structured errors: %+v", allFail.StructuredContent)
	}

	toolRes := svc.FetchTool(ctx, []byte(`{"urls":"[\"http://public.test/text\",\"http://127.0.0.1/secret\"]"}`))
	if toolRes.IsError || len(toolRes.StructuredContent.URLs) != 2 {
		t.Fatalf("FetchTool stringified urls repair failed: isError=%v error=%q urls=%+v", toolRes.IsError, toolRes.Error, toolRes.StructuredContent)
	}

	failover := newFetchTestService(t, h, MapConfig{KeyFetchProviders: "crawl4ai,http"})
	fr := failover.Fetch(ctx, FetchParams{URL: "http://public.test/text"})
	if fr.IsError || fr.StructuredContent.URLs[0].Content != "first line title\nsecond line body" {
		t.Fatalf("provider failover to http failed: isError=%v error=%q", fr.IsError, fr.Error)
	}
	allBadProviders := newFetchTestService(t, h, MapConfig{KeyFetchProviders: "crawl4ai,gemini"})
	br := allBadProviders.Fetch(ctx, FetchParams{URL: "http://public.test/text"})
	if !br.IsError || !strings.Contains(br.Error, "crawl4ai") || !strings.Contains(br.Error, "not implemented") {
		t.Fatalf("expected unimplemented provider error, got isError=%v error=%q", br.IsError, br.Error)
	}

	hugeCfg := newFetchTestService(t, h, MapConfig{KeyFetchMaxBytes: "100"})
	big := hugeCfg.Fetch(ctx, FetchParams{URL: "http://public.test/big"})
	if !big.IsError || !strings.Contains(big.Error, "Response too large (limit 100 bytes)") {
		t.Fatalf("expected size limit error with configured limit, got isError=%v error=%q", big.IsError, big.Error)
	}
}

func fetchText(res FetchResult) string {
	if len(res.Content) == 0 {
		return ""
	}
	return res.Content[0].Text
}

func jsonContent(res FetchResult) string {
	if res.StructuredContent != nil && len(res.StructuredContent.URLs) > 0 {
		return res.StructuredContent.URLs[0].Content
	}
	return ""
}

var _ = json.Marshal
