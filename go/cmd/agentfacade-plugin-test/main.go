// Command agentfacade-plugin-test is the plugin test runner (plugin runtime
// verification plan §3.2): it loads a plugin in the production pluginrt.Host
// (same moejs runtime, same host object, same hook validation and streaming
// path) and exposes a small NDJSON protocol over stdin/stdout so plugin
// repositories can run e2e tests against the real host from Node.
//
// Test mode opens only two things a plugin test cannot get in production:
//
//   - a throwaway data directory created with os.MkdirTemp and removed on
//     shutdown / stdin EOF (the default data directory is never touched);
//   - AllowInternal on host.http.fetch so a local fake upstream bound to
//     127.0.0.1 can stand in for vendor hosts.
//
// Store, config and clock are injectable so tests can be deterministic.
// host.sleep is untouched and still waits in real wall-clock time.
//
// Wire format: one JSON object per line (NDJSON), requests on stdin and
// responses on stdout; stderr is for humans.
//
//	request   {"id": <any>, "method": "<name>", "params": {...}}
//	response  {"id": <any>, "ok": true,  "result": <any>}
//	          {"id": <any>, "ok": false, "error": {"code": "...", "message": "..."}}
//
// Methods: load, call, callStream, store.account.get/set/list/delete, store.plugin.get/set/list/delete,
// store.secrets.get/set/delete, config.get,
// config.set, clock.set, clock.advance, logs, shutdown. See
// docs/architecture/plugin-testing.md for the full protocol and examples.
package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"agentfacade/internal/pluginrt"
)

func main() {
	if err := run(os.Stdin, os.Stdout, os.Stderr); err != nil {
		fmt.Fprintln(os.Stderr, "agentfacade-plugin-test:", err)
		os.Exit(1)
	}
}

// run drives one NDJSON session. It returns nil after shutdown or stdin EOF;
// the session's temporary directory is removed before run returns.
func run(r io.Reader, w io.Writer, stderr io.Writer) error {
	s, err := newSession(stderr)
	if err != nil {
		return err
	}
	defer s.cleanup()

	br := bufio.NewReader(r)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	for {
		line, rerr := br.ReadBytes('\n')
		if trimmed := bytes.TrimSpace(line); len(trimmed) > 0 {
			stop := s.handleLine(trimmed, enc, stderr)
			if stop {
				return nil
			}
		}
		if rerr != nil {
			if errors.Is(rerr, io.EOF) {
				return nil
			}
			return rerr
		}
	}
}

type session struct {
	tempDir string
	stderr  io.Writer

	store *memStore
	cfg   *configStore
	clock *testClock
	logs  *captureState
	log   *slog.Logger

	host        *pluginrt.Host
	loadedPaths []string
	primaryID   string
	callTimeout time.Duration
}

func newSession(stderr io.Writer) (*session, error) {
	tmp, err := os.MkdirTemp("", "agentfacade-plugin-test-*")
	if err != nil {
		return nil, fmt.Errorf("agentfacade-plugin-test: create temp data dir: %w", err)
	}
	logState := &captureState{}
	s := &session{
		tempDir: tmp,
		stderr:  stderr,
		store:   newMemStore(),
		cfg:     newConfigStore(),
		clock:   &testClock{},
		logs:    logState,
		log:     slog.New(&captureHandler{state: logState}),
	}
	return s, nil
}

func (s *session) cleanup() {
	if s.tempDir == "" {
		return
	}
	if err := os.RemoveAll(s.tempDir); err != nil {
		fmt.Fprintf(s.stderr, "agentfacade-plugin-test: remove temp dir: %v\n", err)
	}
	s.tempDir = ""
}

// --- protocol envelope ---

type rpcRequest struct {
	ID     json.RawMessage `json:"id"`
	Method string          `json:"method"`
	Params json.RawMessage `json:"params"`
}

type rpcError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

type rpcResponse struct {
	ID     json.RawMessage `json:"id"`
	OK     bool            `json:"ok"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  *rpcError       `json:"error,omitempty"`
}

func (s *session) handleLine(line []byte, enc *json.Encoder, stderr io.Writer) (stop bool) {
	var req rpcRequest
	if err := json.Unmarshal(line, &req); err != nil {
		writeResponse(enc, stderr, nil, nil, &rpcError{Code: "bad_request", Message: "invalid JSON request: " + err.Error()})
		return false
	}
	result, rerr := s.dispatch(req.Method, req.Params)
	if req.Method == "shutdown" && rerr == nil {
		stop = true
	}
	writeResponse(enc, stderr, req.ID, result, rerr)
	return stop
}

func writeResponse(enc *json.Encoder, stderr io.Writer, id json.RawMessage, result any, rerr *rpcError) {
	resp := rpcResponse{ID: id}
	if len(resp.ID) == 0 {
		resp.ID = json.RawMessage("null")
	}
	if rerr != nil {
		resp.OK = false
		resp.Error = rerr
	} else {
		resp.OK = true
		if result == nil {
			resp.Result = json.RawMessage("null")
		} else {
			b, err := json.Marshal(result)
			if err != nil {
				resp.OK = false
				resp.Result = nil
				resp.Error = &rpcError{Code: "internal_error", Message: "encode result: " + err.Error()}
			} else {
				resp.Result = b
			}
		}
	}
	if err := enc.Encode(resp); err != nil {
		fmt.Fprintf(stderr, "agentfacade-plugin-test: write response: %v\n", err)
	}
}

func (s *session) dispatch(method string, params json.RawMessage) (any, *rpcError) {
	switch method {
	case "load":
		return s.load(params)
	case "call":
		return s.call(params)
	case "callHandle":
		return s.callHandle(params)
	case "store.account.get":
		return s.storeAccountGet(params)
	case "store.account.set":
		return s.storeAccountSet(params)
	case "store.account.list":
		return s.storeAccountList(params)
	case "store.account.delete":
		return s.storeAccountDelete(params)
	case "store.plugin.get":
		return s.storePluginGet(params)
	case "store.plugin.set":
		return s.storePluginSet(params)
	case "store.plugin.list":
		return s.storePluginList(params)
	case "store.plugin.delete":
		return s.storePluginDelete(params)
	case "store.secrets.get":
		return s.storeSecretsGet(params)
	case "store.secrets.set":
		return s.storeSecretsSet(params)
	case "store.secrets.delete":
		return s.storeSecretsDelete(params)
	case "config.get":
		return s.configGet(params)
	case "config.set":
		return s.configSet(params)
	case "clock.set":
		return s.clockSet(params)
	case "clock.advance":
		return s.clockAdvance(params)
	case "logs":
		return s.logsList()
	case "shutdown":
		return nil, nil
	default:
		return nil, &rpcError{Code: "method_not_found", Message: fmt.Sprintf("unknown method %q", method)}
	}
}

func decodeParams(raw json.RawMessage, dst any) error {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || string(trimmed) == "null" {
		return nil
	}
	return json.Unmarshal(trimmed, dst)
}

func invalidParams(format string, args ...any) *rpcError {
	return &rpcError{Code: "invalid_params", Message: fmt.Sprintf(format, args...)}
}

// --- load ---

type loadParams struct {
	Dir           string                     `json:"dir"`
	Config        map[string]json.RawMessage `json:"config"`
	Store         *storePreload              `json:"store"`
	CallTimeoutMs *int64                     `json:"callTimeoutMs"`
	NowMs         *int64                     `json:"nowMs"`
}

// storePreload is the load-time store seeding (task 02): account rows
// per account id, plugin-level rows, and secrets rows by key. It is
// applied after the plugin is identified, because plugin_store rows
// are scoped by the plugin id the scan discovers
type storePreload struct {
	Account map[string]map[string]json.RawMessage `json:"account"`
	Plugin  map[string]json.RawMessage            `json:"plugin"`
	Secrets map[string]json.RawMessage            `json:"secrets"`
}

type pluginInfo struct {
	ID           string                `json:"id"`
	State        pluginrt.State        `json:"state"`
	Err          string                `json:"err"`
	Path         string                `json:"path"`
	Manifest     pluginrt.Manifest     `json:"manifest"`
	Capabilities []pluginrt.Capability `json:"capabilities"`
}

type loadResult struct {
	Plugin pluginInfo `json:"plugin"`
}

func (s *session) load(raw json.RawMessage) (any, *rpcError) {
	var p loadParams
	if err := decodeParams(raw, &p); err != nil {
		return nil, invalidParams("load: %v", err)
	}
	dir := strings.TrimSpace(p.Dir)
	if dir == "" {
		return nil, invalidParams("load: params.dir is required")
	}
	if _, err := os.Stat(dir); err != nil {
		return nil, &rpcError{Code: "load_error", Message: fmt.Sprintf("load: plugin path %q: %v", dir, err)}
	}
	for k, v := range p.Config {
		s.cfg.set(k, v)
	}
	// Store preload is applied after the scan below, once the plugin
	// id is known (plugin_store rows are scoped by it)
	if p.CallTimeoutMs != nil {
		s.callTimeout = time.Duration(*p.CallTimeoutMs) * time.Millisecond
	}
	if p.NowMs != nil {
		s.clock.Set(*p.NowMs)
	}

	cleanDir := filepath.Clean(dir)
	added := false
	if !containsPath(s.loadedPaths, cleanDir) {
		s.loadedPaths = append(s.loadedPaths, cleanDir)
		added = true
	}
	opts := pluginrt.HostOptions{
		CallTimeout:   s.callTimeout,
		Store:         s.store,
		ConfigGet:     s.configGetForPlugin,
		Logger:        s.log,
		Now:           s.clock.Now,
		AllowInternal: true,
	}
	h := pluginrt.NewHost(nil, opts)
	if err := h.ScanWithPaths(context.Background(), append([]string(nil), s.loadedPaths...)); err != nil {
		if added {
			s.loadedPaths = s.loadedPaths[:len(s.loadedPaths)-1]
		}
		return nil, &rpcError{Code: "load_error", Message: err.Error()}
	}

	var matched *pluginrt.Plugin
	for _, pl := range h.List() {
		if filepath.Clean(pl.Path) == cleanDir {
			cp := pl
			matched = &cp
			break
		}
	}
	if matched == nil {
		if added {
			s.loadedPaths = s.loadedPaths[:len(s.loadedPaths)-1]
		}
		return nil, &rpcError{Code: "load_error", Message: fmt.Sprintf("load: no plugin found at %q", dir)}
	}
	s.host = h
	s.primaryID = matched.Manifest.ID
	if p.Store != nil {
		if rerr := s.applyStorePreload(p.Store, matched.Manifest.ID); rerr != nil {
			return nil, rerr
		}
	}

	caps := h.CapabilitiesOf(matched.Manifest.ID)
	if caps == nil {
		caps = []pluginrt.Capability{}
	}
	info := pluginInfo{
		ID:           matched.Manifest.ID,
		State:        matched.State,
		Path:         matched.Path,
		Manifest:     matched.Manifest,
		Capabilities: caps,
	}
	if matched.Err != nil {
		info.Err = matched.Err.Error()
	}
	return loadResult{Plugin: info}, nil
}

func containsPath(paths []string, dir string) bool {
	for _, p := range paths {
		if filepath.Clean(p) == dir {
			return true
		}
	}
	return false
}

// --- call / callStream ---

// platformWire is the optional per-call platform binding (params.platform):
// tests bind it to exercise the same host.platform() surface production
// callers get from callCtxForRow / loginCallCtx.
type platformWire struct {
	PlatformID   string   `json:"platformId"`
	Kind         string   `json:"kind"`
	Label        string   `json:"label"`
	BaseURL      string   `json:"baseUrl"`
	AllowedHosts []string `json:"allowedHosts"`
}

func (p *platformWire) platformContext() *pluginrt.PlatformContext {
	if p == nil {
		return nil
	}
	return &pluginrt.PlatformContext{
		PlatformID:   p.PlatformID,
		Kind:         p.Kind,
		Label:        p.Label,
		BaseURL:      p.BaseURL,
		AllowedHosts: append([]string(nil), p.AllowedHosts...),
		Enabled:      true,
	}
}

type callParams struct {
	PluginID  string          `json:"pluginId"`
	Hook      string          `json:"hook"`
	AccountID string          `json:"accountId"`
	Platform  *platformWire   `json:"platform"`
	Args      json.RawMessage `json:"args"`
	MultiArgs json.RawMessage `json:"multiArgs"`
}

func (s *session) resolvePlugin(id string) (string, *rpcError) {
	if s.host == nil {
		return "", &rpcError{Code: "not_loaded", Message: "no plugin loaded; call load first"}
	}
	if id != "" {
		return id, nil
	}
	if s.primaryID == "" {
		return "", &rpcError{Code: "not_loaded", Message: "no plugin loaded; call load first"}
	}
	return s.primaryID, nil
}

func (s *session) call(raw json.RawMessage) (any, *rpcError) {
	var p callParams
	if err := decodeParams(raw, &p); err != nil {
		return nil, invalidParams("call: %v", err)
	}
	if strings.TrimSpace(p.Hook) == "" {
		return nil, invalidParams("call: params.hook is required")
	}
	pluginID, rerr := s.resolvePlugin(p.PluginID)
	if rerr != nil {
		return nil, rerr
	}
	ctx := context.Background()
	if pc := p.Platform.platformContext(); pc != nil {
		ctx = pluginrt.WithCall(ctx, pluginrt.CallContext{Platform: pc})
	}
	var out json.RawMessage
	var err error

	multiRaw := bytes.TrimSpace(p.MultiArgs)
	if len(multiRaw) > 0 && string(multiRaw) != "null" {
		var items []json.RawMessage
		if jerr := json.Unmarshal(multiRaw, &items); jerr != nil {
			return nil, invalidParams("call: params.multiArgs must be an array: %v", jerr)
		}
		args := make([]any, len(items))
		for i, item := range items {
			args[i] = item
		}
		out, err = s.host.CallMulti(ctx, pluginID, p.AccountID, p.Hook, args...)
	} else if p.AccountID != "" {
		out, err = s.host.CallForAccount(ctx, pluginID, p.AccountID, p.Hook, rawArg(p.Args))
	} else {
		out, err = s.host.Call(ctx, pluginID, p.Hook, rawArg(p.Args))
	}
	if err != nil {
		return nil, &rpcError{Code: "hook_error", Message: err.Error()}
	}
	if len(out) == 0 {
		return json.RawMessage("null"), nil
	}
	return out, nil
}

// rawArg preserves the difference between an absent args field (nil: pass no
// argument) and an explicit JSON null (pass JS null).
func rawArg(raw json.RawMessage) any {
	if len(raw) == 0 {
		return nil
	}
	return raw
}

type callHandleParams struct {
	PluginID  string          `json:"pluginId"`
	AccountID string          `json:"accountId"`
	Platform  *platformWire   `json:"platform"`
	ModelID   string          `json:"modelId"`
	Dialect   string          `json:"dialect"`
	Req       json.RawMessage `json:"req"`
}

type callHandleResult struct {
	Status  int               `json:"status"`
	Headers map[string]string `json:"headers"`
	Body    string            `json:"body"`
}

// callHandle drives the plugin's handle(ctx, call) hook. req is the call
// body (the standard dialect request object; a JSON string form is
// unwrapped the way the old callStream req accepted one). The reply is
// returned as status + headers + body text — dialect decoding stays the
// caller's job, exactly as the pipeline does it in production.
func (s *session) callHandle(raw json.RawMessage) (any, *rpcError) {
	var p callHandleParams
	if err := decodeParams(raw, &p); err != nil {
		return nil, invalidParams("callHandle: %v", err)
	}
	pluginID, rerr := s.resolvePlugin(p.PluginID)
	if rerr != nil {
		return nil, rerr
	}
	reqBytes := []byte(nil)
	trimmedReq := bytes.TrimSpace(p.Req)
	if len(trimmedReq) > 0 {
		if trimmedReq[0] == '"' {
			var inner string
			if jerr := json.Unmarshal(trimmedReq, &inner); jerr != nil {
				return nil, invalidParams("callHandle: params.req string: %v", jerr)
			}
			reqBytes = []byte(inner)
		} else {
			reqBytes = trimmedReq
		}
		if len(reqBytes) > 0 && !json.Valid(reqBytes) {
			return nil, invalidParams("callHandle: params.req is not valid JSON")
		}
	}
	modelID := p.ModelID
	if modelID == "" && len(reqBytes) > 0 {
		var obj struct {
			Model string `json:"model"`
		}
		if err := json.Unmarshal(reqBytes, &obj); err == nil {
			modelID = obj.Model
		}
	}
	dialectName := p.Dialect
	if dialectName == "" {
		dialectName = "chat"
	}
	ctx := context.Background()
	if pc := p.Platform.platformContext(); pc != nil {
		cc := pluginrt.CallContext{Platform: pc}
		if p.AccountID != "" {
			cc.Account = &pluginrt.AccountRef{ID: p.AccountID}
		}
		ctx = pluginrt.WithCall(ctx, cc)
	} else if p.AccountID != "" {
		ctx = pluginrt.WithAccount(ctx, p.AccountID)
	}
	res, err := s.host.CallHandle(ctx, pluginID, pluginrt.HandleCall{
		ModelID: modelID,
		Dialect: dialectName,
		Body:    reqBytes,
	})
	if err != nil {
		return nil, &rpcError{Code: "handle_error", Message: err.Error()}
	}
	defer func() { _ = res.Close() }()
	bodyBytes, rerr2 := io.ReadAll(res.Body)
	if rerr2 != nil {
		return nil, &rpcError{Code: "handle_error", Message: rerr2.Error()}
	}
	return callHandleResult{Status: res.Status, Headers: res.Headers, Body: string(bodyBytes)}, nil
}

// --- store / config / clock / logs ---

type storeParams struct {
	PluginID  string          `json:"pluginId"`
	AccountID string          `json:"accountId"`
	Key       string          `json:"key"`
	Value     json.RawMessage `json:"value"`
	Prefix    string          `json:"prefix"`
	Kind      string          `json:"kind"`
}

// applyStorePreload seeds the memStore from load params under the
// identified plugin id: account rows per account, plugin-level rows
// under the empty account, secrets rows by key
func (s *session) applyStorePreload(pre *storePreload, pluginID string) *rpcError {
	ctx := context.Background()
	for account, entries := range pre.Account {
		for k, v := range entries {
			if _, err := s.store.Set(ctx, pluginID, account, k, v, nil); err != nil {
				return invalidParams("load: store account %q/%q: %v", account, k, err)
			}
		}
	}
	for k, v := range pre.Plugin {
		if _, err := s.store.Set(ctx, pluginID, "", k, v, nil); err != nil {
			return invalidParams("load: store plugin %q: %v", k, err)
		}
	}
	for k, v := range pre.Secrets {
		if _, err := s.store.SecretSet(ctx, k, "secret", v); err != nil {
			return invalidParams("load: store secrets %q: %v", k, err)
		}
	}
	return nil
}

func (s *session) storeRPCPluginID(p storeParams) (string, *rpcError) {
	return s.resolvePlugin(p.PluginID)
}

func storeRPCValue(v json.RawMessage) json.RawMessage {
	if len(bytes.TrimSpace(v)) == 0 {
		return json.RawMessage("null")
	}
	return v
}

func (s *session) storeAccountGet(raw json.RawMessage) (any, *rpcError) {
	var p storeParams
	if err := decodeParams(raw, &p); err != nil {
		return nil, invalidParams("store.account.get: %v", err)
	}
	if p.Key == "" {
		return nil, invalidParams("store.account.get: params.key must be a non-empty string")
	}
	pluginID, rerr := s.storeRPCPluginID(p)
	if rerr != nil {
		return nil, rerr
	}
	v, err := s.store.Get(context.Background(), pluginID, p.AccountID, p.Key)
	if err != nil {
		return nil, &rpcError{Code: "store_error", Message: err.Error()}
	}
	if len(v) == 0 {
		return json.RawMessage("null"), nil
	}
	return v, nil
}

func (s *session) storeAccountSet(raw json.RawMessage) (any, *rpcError) {
	var p storeParams
	if err := decodeParams(raw, &p); err != nil {
		return nil, invalidParams("store.account.set: %v", err)
	}
	if p.Key == "" {
		return nil, invalidParams("store.account.set: params.key must be a non-empty string")
	}
	pluginID, rerr := s.storeRPCPluginID(p)
	if rerr != nil {
		return nil, rerr
	}
	v := storeRPCValue(p.Value)
	next, err := s.store.Set(context.Background(), pluginID, p.AccountID, p.Key, v, nil)
	if err != nil {
		return nil, &rpcError{Code: "store_error", Message: err.Error()}
	}
	return next, nil
}

func (s *session) storeAccountList(raw json.RawMessage) (any, *rpcError) {
	var p storeParams
	if err := decodeParams(raw, &p); err != nil {
		return nil, invalidParams("store.account.list: %v", err)
	}
	pluginID, rerr := s.storeRPCPluginID(p)
	if rerr != nil {
		return nil, rerr
	}
	keys, err := s.store.List(context.Background(), pluginID, p.AccountID, p.Prefix)
	if err != nil {
		return nil, &rpcError{Code: "store_error", Message: err.Error()}
	}
	if keys == nil {
		keys = []string{}
	}
	return keys, nil
}

func (s *session) storeAccountDelete(raw json.RawMessage) (any, *rpcError) {
	var p storeParams
	if err := decodeParams(raw, &p); err != nil {
		return nil, invalidParams("store.account.delete: %v", err)
	}
	if p.Key == "" {
		return nil, invalidParams("store.account.delete: params.key must be a non-empty string")
	}
	pluginID, rerr := s.storeRPCPluginID(p)
	if rerr != nil {
		return nil, rerr
	}
	deleted, err := s.store.Delete(context.Background(), pluginID, p.AccountID, p.Key)
	if err != nil {
		return nil, &rpcError{Code: "store_error", Message: err.Error()}
	}
	return deleted, nil
}

func (s *session) storePluginGet(raw json.RawMessage) (any, *rpcError) {
	var p storeParams
	if err := decodeParams(raw, &p); err != nil {
		return nil, invalidParams("store.plugin.get: %v", err)
	}
	if p.Key == "" {
		return nil, invalidParams("store.plugin.get: params.key must be a non-empty string")
	}
	pluginID, rerr := s.storeRPCPluginID(p)
	if rerr != nil {
		return nil, rerr
	}
	v, err := s.store.Get(context.Background(), pluginID, "", p.Key)
	if err != nil {
		return nil, &rpcError{Code: "store_error", Message: err.Error()}
	}
	if len(v) == 0 {
		return json.RawMessage("null"), nil
	}
	return v, nil
}

func (s *session) storePluginSet(raw json.RawMessage) (any, *rpcError) {
	var p storeParams
	if err := decodeParams(raw, &p); err != nil {
		return nil, invalidParams("store.plugin.set: %v", err)
	}
	if p.Key == "" {
		return nil, invalidParams("store.plugin.set: params.key must be a non-empty string")
	}
	pluginID, rerr := s.storeRPCPluginID(p)
	if rerr != nil {
		return nil, rerr
	}
	v := storeRPCValue(p.Value)
	next, err := s.store.Set(context.Background(), pluginID, "", p.Key, v, nil)
	if err != nil {
		return nil, &rpcError{Code: "store_error", Message: err.Error()}
	}
	return next, nil
}

func (s *session) storePluginList(raw json.RawMessage) (any, *rpcError) {
	var p storeParams
	if err := decodeParams(raw, &p); err != nil {
		return nil, invalidParams("store.plugin.list: %v", err)
	}
	pluginID, rerr := s.storeRPCPluginID(p)
	if rerr != nil {
		return nil, rerr
	}
	keys, err := s.store.List(context.Background(), pluginID, "", p.Prefix)
	if err != nil {
		return nil, &rpcError{Code: "store_error", Message: err.Error()}
	}
	if keys == nil {
		keys = []string{}
	}
	return keys, nil
}

func (s *session) storePluginDelete(raw json.RawMessage) (any, *rpcError) {
	var p storeParams
	if err := decodeParams(raw, &p); err != nil {
		return nil, invalidParams("store.plugin.delete: %v", err)
	}
	if p.Key == "" {
		return nil, invalidParams("store.plugin.delete: params.key must be a non-empty string")
	}
	pluginID, rerr := s.storeRPCPluginID(p)
	if rerr != nil {
		return nil, rerr
	}
	deleted, err := s.store.Delete(context.Background(), pluginID, "", p.Key)
	if err != nil {
		return nil, &rpcError{Code: "store_error", Message: err.Error()}
	}
	return deleted, nil
}

func (s *session) storeSecretsGet(raw json.RawMessage) (any, *rpcError) {
	var p storeParams
	if err := decodeParams(raw, &p); err != nil {
		return nil, invalidParams("store.secrets.get: %v", err)
	}
	if p.Key == "" {
		return nil, invalidParams("store.secrets.get: params.key must be a non-empty string")
	}
	v, err := s.store.SecretGet(context.Background(), p.Key)
	if err != nil {
		return nil, &rpcError{Code: "store_error", Message: err.Error()}
	}
	if len(v) == 0 {
		return json.RawMessage("null"), nil
	}
	return v, nil
}

func (s *session) storeSecretsSet(raw json.RawMessage) (any, *rpcError) {
	var p storeParams
	if err := decodeParams(raw, &p); err != nil {
		return nil, invalidParams("store.secrets.set: %v", err)
	}
	if p.Key == "" {
		return nil, invalidParams("store.secrets.set: params.key must be a non-empty string")
	}
	v := storeRPCValue(p.Value)
	kind := p.Kind
	if kind == "" {
		kind = "secret"
	}
	next, err := s.store.SecretSet(context.Background(), p.Key, kind, v)
	if err != nil {
		return nil, &rpcError{Code: "store_error", Message: err.Error()}
	}
	return next, nil
}

func (s *session) storeSecretsDelete(raw json.RawMessage) (any, *rpcError) {
	var p storeParams
	if err := decodeParams(raw, &p); err != nil {
		return nil, invalidParams("store.secrets.delete: %v", err)
	}
	if p.Key == "" {
		return nil, invalidParams("store.secrets.delete: params.key must be a non-empty string")
	}
	deleted, err := s.store.SecretDelete(context.Background(), p.Key)
	if err != nil {
		return nil, &rpcError{Code: "store_error", Message: err.Error()}
	}
	return deleted, nil
}

type configParams struct {
	Key   string          `json:"key"`
	Value json.RawMessage `json:"value"`
}

func (s *session) configGet(raw json.RawMessage) (any, *rpcError) {
	var p configParams
	if err := decodeParams(raw, &p); err != nil {
		return nil, invalidParams("config.get: %v", err)
	}
	if p.Key == "" {
		return nil, invalidParams("config.get: params.key must be a non-empty string")
	}
	v, ok := s.cfg.get(p.Key)
	if !ok || len(v) == 0 {
		return json.RawMessage("null"), nil
	}
	return v, nil
}

func (s *session) configSet(raw json.RawMessage) (any, *rpcError) {
	var p configParams
	if err := decodeParams(raw, &p); err != nil {
		return nil, invalidParams("config.set: %v", err)
	}
	if p.Key == "" {
		return nil, invalidParams("config.set: params.key must be a non-empty string")
	}
	v := p.Value
	if len(bytes.TrimSpace(v)) == 0 {
		v = json.RawMessage("null")
	}
	s.cfg.set(p.Key, v)
	return v, nil
}

type clockSetParams struct {
	NowMs *int64 `json:"nowMs"`
}

type clockAdvanceParams struct {
	Ms *int64 `json:"ms"`
}

type clockResult struct {
	NowMs int64 `json:"nowMs"`
}

func (s *session) clockSet(raw json.RawMessage) (any, *rpcError) {
	var p clockSetParams
	if err := decodeParams(raw, &p); err != nil {
		return nil, invalidParams("clock.set: %v", err)
	}
	if p.NowMs == nil {
		return nil, invalidParams("clock.set: params.nowMs is required")
	}
	s.clock.Set(*p.NowMs)
	return clockResult{NowMs: s.clock.CurrentMs()}, nil
}

func (s *session) clockAdvance(raw json.RawMessage) (any, *rpcError) {
	var p clockAdvanceParams
	if err := decodeParams(raw, &p); err != nil {
		return nil, invalidParams("clock.advance: %v", err)
	}
	if p.Ms == nil {
		return nil, invalidParams("clock.advance: params.ms is required")
	}
	return clockResult{NowMs: s.clock.Advance(*p.Ms)}, nil
}

type logsResult struct {
	Entries []logEntry `json:"entries"`
}

func (s *session) logsList() (any, *rpcError) {
	return logsResult{Entries: s.logs.snapshot()}, nil
}

func (s *session) configGetForPlugin(ctx context.Context, pluginID, key string) (json.RawMessage, error) {
	v, ok := s.cfg.get(key)
	if !ok {
		return nil, nil
	}
	return v, nil
}

// --- injectable store / config / clock ---

type memSecret struct {
	kind  string
	value json.RawMessage
}

// memStore is the in-memory StoreIface for the test runner: plugin_store
// rows scoped by plugin+account (empty account lands under '0', as in
// the real store) and secrets rows kept apart by key. Set serializes the
// whole read-compute-write under setMu, mirroring the production store's
// BEGIN IMMEDIATE transaction, so a concurrent writer cannot slip between
// an updater's read and its write. The updater re-enters JS on the calling
// goroutine, but the host layer rejects re-entrant host.store calls from
// inside an updater before they reach this store, so holding setMu across
// the callback cannot self-deadlock through the JS path; the map lock mu
// stays short-lived so plain reads during an updater still proceed
type memStore struct {
	mu      sync.Mutex
	setMu   sync.Mutex
	data    map[string]map[string]map[string]json.RawMessage
	secrets map[string]memSecret
}

func newMemStore() *memStore {
	return &memStore{
		data:    map[string]map[string]map[string]json.RawMessage{},
		secrets: map[string]memSecret{},
	}
}

func memAccount(accountID string) string {
	if accountID == "" {
		return "0"
	}
	return accountID
}

func (m *memStore) bucketLocked(pluginID, accountID string) map[string]json.RawMessage {
	byAccount := m.data[pluginID]
	if byAccount == nil {
		byAccount = map[string]map[string]json.RawMessage{}
		m.data[pluginID] = byAccount
	}
	entries := byAccount[memAccount(accountID)]
	if entries == nil {
		entries = map[string]json.RawMessage{}
		byAccount[memAccount(accountID)] = entries
	}
	return entries
}

func (m *memStore) Get(_ context.Context, pluginID, accountID, key string) (json.RawMessage, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	entries := m.data[pluginID][memAccount(accountID)]
	v, ok := entries[key]
	if !ok {
		return nil, nil
	}
	return append(json.RawMessage(nil), v...), nil
}

func (m *memStore) Set(_ context.Context, pluginID, accountID, key string, v json.RawMessage, updater func(current json.RawMessage) (json.RawMessage, error)) (json.RawMessage, error) {
	next := v
	// Serialize the whole read-compute-write (see the memStore comment):
	// setMu, not mu, is held across the updater so the map stays readable
	m.setMu.Lock()
	defer m.setMu.Unlock()
	if updater != nil {
		m.mu.Lock()
		cur := append(json.RawMessage(nil), m.data[pluginID][memAccount(accountID)][key]...)
		m.mu.Unlock()
		if len(cur) == 0 {
			cur = json.RawMessage("null")
		}
		computed, err := updater(cur)
		if err != nil {
			return nil, err
		}
		next = computed
	}
	if len(next) == 0 {
		next = json.RawMessage("null")
	}
	if !json.Valid(next) {
		return nil, fmt.Errorf("store value for %q is not valid JSON", key)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.bucketLocked(pluginID, accountID)[key] = append(json.RawMessage(nil), next...)
	return append(json.RawMessage(nil), next...), nil
}

func (m *memStore) List(_ context.Context, pluginID, accountID, prefix string) ([]string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := []string{}
	for key := range m.data[pluginID][memAccount(accountID)] {
		if strings.HasPrefix(key, prefix) {
			out = append(out, key)
		}
	}
	sort.Strings(out)
	return out, nil
}

func (m *memStore) Delete(_ context.Context, pluginID, accountID, key string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	entries := m.data[pluginID][memAccount(accountID)]
	if _, ok := entries[key]; !ok {
		return false, nil
	}
	delete(entries, key)
	return true, nil
}

func (m *memStore) SecretGet(_ context.Context, key string) (json.RawMessage, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	sec, ok := m.secrets[key]
	if !ok {
		return nil, nil
	}
	return append(json.RawMessage(nil), sec.value...), nil
}

func (m *memStore) SecretSet(_ context.Context, key, kind string, v json.RawMessage) (json.RawMessage, error) {
	trimmed := json.RawMessage(strings.TrimSpace(string(v)))
	if len(trimmed) == 0 {
		trimmed = json.RawMessage("null")
	}
	if !json.Valid(trimmed) {
		return nil, fmt.Errorf("store value for %q is not valid JSON", key)
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	// Null (after trimming, as in production) clears the row instead of
	// storing a "null" credential the panel would read as live
	if string(trimmed) == "null" {
		delete(m.secrets, key)
		return json.RawMessage("null"), nil
	}
	if kind == "" {
		kind = "secret"
	}
	m.secrets[key] = memSecret{kind: kind, value: append(json.RawMessage(nil), trimmed...)}
	return append(json.RawMessage(nil), trimmed...), nil
}

func (m *memStore) SecretDelete(_ context.Context, key string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if _, ok := m.secrets[key]; !ok {
		return false, nil
	}
	delete(m.secrets, key)
	return true, nil
}

type configStore struct {
	mu   sync.Mutex
	data map[string]json.RawMessage
}

func newConfigStore() *configStore {
	return &configStore{data: map[string]json.RawMessage{}}
}

func (c *configStore) get(key string) (json.RawMessage, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	v, ok := c.data[key]
	if !ok {
		return nil, false
	}
	return append(json.RawMessage(nil), v...), true
}

func (c *configStore) set(key string, v json.RawMessage) {
	if len(v) == 0 {
		v = json.RawMessage("null")
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.data[key] = append(json.RawMessage(nil), v...)
}

// testClock backs HostOptions.Now. When fixed it returns the injected
// millisecond value; otherwise it follows the wall clock. host.now() reads
// this clock, host.sleep() still sleeps in real time.
type testClock struct {
	mu    sync.Mutex
	fixed bool
	ms    int64
}

func (c *testClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.fixed {
		return time.UnixMilli(c.ms)
	}
	return time.Now()
}

func (c *testClock) Set(ms int64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.fixed = true
	c.ms = ms
}

func (c *testClock) Advance(delta int64) int64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.fixed {
		c.fixed = true
		c.ms = time.Now().UnixMilli()
	}
	c.ms += delta
	return c.ms
}

func (c *testClock) CurrentMs() int64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.fixed {
		return c.ms
	}
	return time.Now().UnixMilli()
}

// --- captured host logs ---

type logEntry struct {
	TimeMs int64          `json:"timeMs"`
	Level  string         `json:"level"`
	Msg    string         `json:"msg"`
	Attrs  map[string]any `json:"attrs"`
}

type captureState struct {
	mu      sync.Mutex
	entries []logEntry
}

func (s *captureState) snapshot() []logEntry {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]logEntry, len(s.entries))
	copy(out, s.entries)
	return out
}

type captureHandler struct {
	state  *captureState
	attrs  []slog.Attr
	groups []string
}

func (h *captureHandler) Enabled(context.Context, slog.Level) bool { return true }

func (h *captureHandler) Handle(_ context.Context, r slog.Record) error {
	attrs := map[string]any{}
	for _, a := range h.attrs {
		addSlogAttr(attrs, h.groups, a)
	}
	r.Attrs(func(a slog.Attr) bool {
		addSlogAttr(attrs, h.groups, a)
		return true
	})
	entry := logEntry{
		TimeMs: r.Time.UnixMilli(),
		Level:  levelName(r.Level),
		Msg:    r.Message,
		Attrs:  attrs,
	}
	h.state.mu.Lock()
	h.state.entries = append(h.state.entries, entry)
	h.state.mu.Unlock()
	return nil
}

func (h *captureHandler) WithAttrs(as []slog.Attr) slog.Handler {
	if len(as) == 0 {
		return h
	}
	return &captureHandler{
		state:  h.state,
		attrs:  append(append([]slog.Attr(nil), h.attrs...), as...),
		groups: append([]string(nil), h.groups...),
	}
}

func (h *captureHandler) WithGroup(name string) slog.Handler {
	if name == "" {
		return h
	}
	return &captureHandler{
		state:  h.state,
		attrs:  append([]slog.Attr(nil), h.attrs...),
		groups: append(append([]string(nil), h.groups...), name),
	}
}

func levelName(l slog.Level) string {
	switch {
	case l < slog.LevelInfo:
		return "debug"
	case l < slog.LevelWarn:
		return "info"
	case l < slog.LevelError:
		return "warn"
	default:
		return "error"
	}
}

func addSlogAttr(dst map[string]any, groups []string, a slog.Attr) {
	key := a.Key
	if len(groups) > 0 {
		key = strings.Join(groups, ".") + "." + key
	}
	val := a.Value.Resolve()
	if val.Kind() == slog.KindGroup {
		nested := map[string]any{}
		for _, sub := range val.Group() {
			addSlogAttr(nested, nil, sub)
		}
		if key != "" {
			dst[key] = nested
		}
		return
	}
	if key == "" {
		key = "attr"
	}
	dst[key] = slogValueAny(val)
}

func slogValueAny(v slog.Value) any {
	v = v.Resolve()
	switch v.Kind() {
	case slog.KindString:
		return v.String()
	case slog.KindInt64:
		return v.Int64()
	case slog.KindUint64:
		return v.Uint64()
	case slog.KindFloat64:
		return v.Float64()
	case slog.KindBool:
		return v.Bool()
	case slog.KindDuration:
		return v.Duration().String()
	case slog.KindTime:
		return v.Time().Format(time.RFC3339Nano)
	case slog.KindAny:
		a := v.Any()
		if err, ok := a.(error); ok {
			return err.Error()
		}
		if b, err := json.Marshal(a); err == nil {
			var out any
			if json.Unmarshal(b, &out) == nil {
				return out
			}
		}
		return fmt.Sprint(a)
	default:
		return fmt.Sprint(v.Any())
	}
}
