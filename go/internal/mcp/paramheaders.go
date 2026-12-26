package mcp

// paramheaders.go implements the SEP-2243 x-mcp-header rules (design §4.5):
// translating tool input schema properties into Mcp-Param-* headers, the
// base64 sentinel encoding, the per-account tools/list snapshot cache and the
// entry-side header/body consistency check.

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"math"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"agentfacade/internal/store"
)

const (
	paramHeaderPrefix = "Mcp-Param-"
	sentinelPrefix    = "=?base64?"
	sentinelSuffix    = "?="

	// defaultSnapshotCapacity bounds the in-process tools/list snapshot cache
	// so a client looping servers/accounts cannot grow memory without limit.
	defaultSnapshotCapacity = 64

	maxSafeInteger int64 = 1<<53 - 1
)

type paramKind int

const (
	paramString paramKind = iota
	paramInteger
	paramBoolean
)

type paramMapping struct {
	headerName string
	path       []string
	kind       paramKind
}

type toolMapping struct {
	params []paramMapping
}

// toolSnapshot is one server+account+credential tools/list view. It keeps the
// valid tools' parameter mappings and, separately, tools whose schema was
// invalid so calls to them can log the reason without blocking traffic.
type toolSnapshot struct {
	tools        map[string]toolMapping
	invalidTools map[string]string
}

func emptyToolSnapshot() *toolSnapshot {
	return &toolSnapshot{
		tools:        map[string]toolMapping{},
		invalidTools: map[string]string{},
	}
}

// isTokenChar matches RFC 9110 tchar: ALPHA / DIGIT / "!#$%&'*+-.^_`|~".
func isTokenChar(b byte) bool {
	if b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= '0' && b <= '9' {
		return true
	}
	switch b {
	case '!', '#', '$', '%', '&', '\'', '*', '+', '-', '.', '^', '_', '`', '|', '~':
		return true
	}
	return false
}

// isValidHeaderToken reports whether s is a non-empty RFC 9110 token, which
// excludes spaces, colons, controls and non-ASCII bytes.
func isValidHeaderToken(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if !isTokenChar(s[i]) {
			return false
		}
	}
	return true
}

func isSentinelShape(s string) bool {
	return strings.HasPrefix(s, sentinelPrefix) && strings.HasSuffix(s, sentinelSuffix)
}

// encodeParamHeaderString applies the SEP-2243 string rule: only plain
// printable ASCII is literal; controls, non-ASCII, surrounding space/tab and
// sentinel-shaped literals are base64 wrapped.
func encodeParamHeaderString(s string) string {
	if needsSentinel(s) {
		return sentinelPrefix + base64.StdEncoding.EncodeToString([]byte(s)) + sentinelSuffix
	}
	return s
}

func needsSentinel(s string) bool {
	if s == "" {
		return false
	}
	if s[0] == ' ' || s[0] == '\t' || s[len(s)-1] == ' ' || s[len(s)-1] == '\t' {
		return true
	}
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] > 0x7e {
			return true
		}
	}
	return isSentinelShape(s)
}

// decodeParamHeader reverses encodeParamHeaderString. A value strictly
// wrapped in the case-sensitive sentinel must decode to valid UTF-8 with
// standard base64; anything else is a header mismatch.
func decodeParamHeader(raw string) (string, bool) {
	if !isSentinelShape(raw) {
		return raw, true
	}
	if len(raw) < len(sentinelPrefix)+len(sentinelSuffix) {
		return "", false
	}
	body := raw[len(sentinelPrefix) : len(raw)-len(sentinelSuffix)]
	decoded, err := base64.StdEncoding.Strict().DecodeString(body)
	if err != nil {
		return "", false
	}
	if !utf8.Valid(decoded) {
		return "", false
	}
	return string(decoded), true
}

// isJSONObject reports whether raw is a JSON object (not null, array or
// scalar).
func isJSONObject(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return false
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &obj); err != nil || obj == nil {
		return false
	}
	return true
}

func isJSONNull(raw json.RawMessage) bool {
	return string(bytes.TrimSpace(raw)) == "null"
}

// canonicalParamValue turns a JSON argument value into the wire string the
// header must carry. Type mismatches and out-of-range integers are invalid.
func canonicalParamValue(kind paramKind, raw json.RawMessage) (string, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || isJSONNull(trimmed) {
		return "", false
	}
	switch kind {
	case paramString:
		var s string
		if err := json.Unmarshal(trimmed, &s); err != nil {
			return "", false
		}
		return s, true
	case paramBoolean:
		var b bool
		if err := json.Unmarshal(trimmed, &b); err != nil {
			return "", false
		}
		if b {
			return "true", true
		}
		return "false", true
	case paramInteger:
		dec := json.NewDecoder(bytes.NewReader(trimmed))
		dec.UseNumber()
		var v any
		if err := dec.Decode(&v); err != nil {
			return "", false
		}
		num, ok := v.(json.Number)
		if !ok {
			return "", false
		}
		if iv, err := num.Int64(); err == nil {
			if iv > maxSafeInteger || iv < -maxSafeInteger {
				return "", false
			}
			return strconv.FormatInt(iv, 10), true
		}
		f, err := num.Float64()
		if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
			return "", false
		}
		if f != math.Trunc(f) || f > float64(maxSafeInteger) || f < -float64(maxSafeInteger) {
			return "", false
		}
		return strconv.FormatInt(int64(f), 10), true
	}
	return "", false
}

// lookupParamRaw walks nested argument objects along path. Missing, null or
// non-object intermediates mean the parameter is absent (so its header must
// not appear).
func lookupParamRaw(arguments json.RawMessage, path []string) (json.RawMessage, bool) {
	if len(path) == 0 {
		return nil, false
	}
	cur := arguments
	for i, segment := range path {
		trimmed := bytes.TrimSpace(cur)
		if len(trimmed) == 0 || isJSONNull(trimmed) {
			return nil, false
		}
		var obj map[string]json.RawMessage
		if err := json.Unmarshal(trimmed, &obj); err != nil || obj == nil {
			return nil, false
		}
		raw, ok := obj[segment]
		if !ok {
			return nil, false
		}
		if i == len(path)-1 {
			if isJSONNull(raw) {
				return nil, false
			}
			return raw, true
		}
		cur = raw
	}
	return nil, false
}

// collectSchemaParams walks properties at arbitrary object depth. It returns
// a non-empty reason when the tool's schema violates the x-mcp-header rules.
func collectSchemaParams(schema map[string]json.RawMessage, path []string, seen map[string]bool, out *[]paramMapping) string {
	rawProps, ok := schema["properties"]
	if !ok {
		return ""
	}
	var props map[string]json.RawMessage
	if err := json.Unmarshal(rawProps, &props); err != nil || props == nil {
		return "invalid_properties"
	}
	keys := make([]string, 0, len(props))
	for key := range props {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	for _, propName := range keys {
		var prop map[string]json.RawMessage
		if err := json.Unmarshal(props[propName], &prop); err != nil || prop == nil {
			return "invalid_property_schema"
		}
		propPath := append(append([]string(nil), path...), propName)
		if rawHeader, has := prop["x-mcp-header"]; has {
			var headerName string
			if err := json.Unmarshal(rawHeader, &headerName); err != nil || headerName == "" {
				return "invalid_x_mcp_header"
			}
			if !isValidHeaderToken(headerName) {
				return "invalid_x_mcp_header_name"
			}
			full := paramHeaderPrefix + headerName
			key := strings.ToLower(full)
			if seen[key] {
				return "duplicate_x_mcp_header"
			}
			seen[key] = true
			kind, ok := primitiveParamKind(prop)
			if !ok {
				return "unsupported_x_mcp_header_type"
			}
			*out = append(*out, paramMapping{headerName: full, path: propPath, kind: kind})
			continue
		}
		if _, hasProps := prop["properties"]; hasProps {
			if reason := collectSchemaParams(prop, propPath, seen, out); reason != "" {
				return reason
			}
		}
	}
	return ""
}

func primitiveParamKind(prop map[string]json.RawMessage) (paramKind, bool) {
	rawType, ok := prop["type"]
	if !ok {
		return 0, false
	}
	var typeName string
	if err := json.Unmarshal(rawType, &typeName); err != nil {
		return 0, false
	}
	switch typeName {
	case "string":
		return paramString, true
	case "integer":
		return paramInteger, true
	case "boolean":
		return paramBoolean, true
	}
	return 0, false
}

// parseToolListResult builds a snapshot from a tools/list result object. A
// malformed tool entry becomes an invalid tool (reason recorded) rather than
// failing the whole page, while a malformed result/tools shape is an error.
func parseToolListResult(result json.RawMessage) (*toolSnapshot, error) {
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(result, &obj); err != nil || obj == nil {
		return nil, errors.New("result must be an object")
	}
	snap := emptyToolSnapshot()
	rawTools, ok := obj["tools"]
	if !ok || isJSONNull(rawTools) {
		return snap, nil
	}
	var tools []json.RawMessage
	if err := json.Unmarshal(rawTools, &tools); err != nil {
		return nil, errors.New("result.tools must be an array")
	}
	for _, rawTool := range tools {
		var def struct {
			Name        string          `json:"name"`
			InputSchema json.RawMessage `json:"inputSchema"`
		}
		if err := json.Unmarshal(rawTool, &def); err != nil || def.Name == "" {
			continue
		}
		trimmedSchema := bytes.TrimSpace(def.InputSchema)
		if len(trimmedSchema) == 0 || isJSONNull(trimmedSchema) {
			snap.tools[def.Name] = toolMapping{}
			delete(snap.invalidTools, def.Name)
			continue
		}
		var schema map[string]json.RawMessage
		if err := json.Unmarshal(trimmedSchema, &schema); err != nil || schema == nil {
			snap.invalidTools[def.Name] = "invalid_input_schema"
			delete(snap.tools, def.Name)
			continue
		}
		seen := map[string]bool{}
		var params []paramMapping
		if reason := collectSchemaParams(schema, nil, seen, &params); reason != "" {
			snap.invalidTools[def.Name] = reason
			delete(snap.tools, def.Name)
			continue
		}
		snap.tools[def.Name] = toolMapping{params: params}
		delete(snap.invalidTools, def.Name)
	}
	return snap, nil
}

func mergeToolSnapshots(base, page *toolSnapshot) *toolSnapshot {
	merged := emptyToolSnapshot()
	if base != nil {
		for name, mapping := range base.tools {
			merged.tools[name] = mapping
		}
		for name, reason := range base.invalidTools {
			merged.invalidTools[name] = reason
		}
	}
	if page != nil {
		for name, mapping := range page.tools {
			merged.tools[name] = mapping
			delete(merged.invalidTools, name)
		}
		for name, reason := range page.invalidTools {
			merged.invalidTools[name] = reason
			delete(merged.tools, name)
		}
	}
	return merged
}

type paramExpectation struct {
	headerName string
	present    bool
	value      string
	valid      bool
}

// paramExpectations computes every mapped parameter's presence and canonical
// value from request arguments. The second result is false when the snapshot
// has no valid mapping for toolName.
func paramExpectations(snap *toolSnapshot, toolName string, arguments json.RawMessage) ([]paramExpectation, bool) {
	if snap == nil {
		return nil, false
	}
	mapping, ok := snap.tools[toolName]
	if !ok {
		return nil, false
	}
	out := make([]paramExpectation, 0, len(mapping.params))
	for _, pm := range mapping.params {
		raw, present := lookupParamRaw(arguments, pm.path)
		exp := paramExpectation{headerName: pm.headerName, present: present}
		if present {
			value, ok := canonicalParamValue(pm.kind, raw)
			exp.value = value
			exp.valid = ok
		}
		out = append(out, exp)
	}
	return out, true
}

// paramHeaderValuesFromSnapshot returns the headers to send for a prepared
// request body. Only present, valid parameters produce headers.
func paramHeaderValuesFromSnapshot(snap *toolSnapshot, toolName string, arguments json.RawMessage) map[string]string {
	expectations, ok := paramExpectations(snap, toolName, arguments)
	if !ok {
		return nil
	}
	out := make(map[string]string, len(expectations))
	for _, exp := range expectations {
		if exp.present && exp.valid {
			out[exp.headerName] = encodeParamHeaderString(exp.value)
		}
	}
	return out
}

func headerValuesFold(h http.Header, name string) []string {
	var out []string
	for key, values := range h {
		if strings.EqualFold(key, name) {
			out = append(out, values...)
		}
	}
	return out
}

func hasAnyParamHeader(header http.Header) bool {
	prefix := strings.ToLower(paramHeaderPrefix)
	for name := range header {
		if strings.HasPrefix(strings.ToLower(name), prefix) {
			return true
		}
	}
	return false
}

// refreshEntrySnapshot fetches one tools/list page with the same credential so
// entry validation can check a client that called before any catalog was
// cached. It never writes the response to the client.
func (p *Proxy) refreshEntrySnapshot(ctx context.Context, srv store.McpServerRow, cred credential) bool {
	timeout := time.Duration(srv.TimeoutMs) * time.Millisecond
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	maxBytes := srv.MaxResponseBytes
	if maxBytes <= 0 {
		maxBytes = 10485760
	}
	_, _, ok := p.refreshToolsList(ctx, srv, cred, srv.URL, maxBytes)
	return ok
}

// validateParamHeaders enforces SEP-2243 param header consistency on the
// modern tools/call entry. A missing snapshot or unknown tool together with
// any Mcp-Param-* header triggers one internal tools/list refresh so a client
// cannot bypass validation by calling before the catalog is cached.
func (p *Proxy) validateParamHeaders(ctx context.Context, srv store.McpServerRow, cred credential, req rpcRequest, header http.Header) *proxyError {
	params, perr := paramsObject(req.params)
	if perr != nil {
		return nil
	}
	toolName := stringAt(params, "name")
	if toolName == "" {
		return nil
	}
	hasParamHeader := hasAnyParamHeader(header)
	_, snap, ok := p.snapshotsFor(srv, cred)
	refreshed := false
	for {
		if !ok || snap == nil {
			if !hasParamHeader {
				return nil
			}
			if refreshed {
				return headerMismatch("Mcp-Param headers do not match the request body")
			}
			if !p.refreshEntrySnapshot(ctx, srv, cred) {
				p.logger().Warn("mcp param header snapshot refresh failed", "server", srv.ID)
				return upstreamUnavailable()
			}
			_, snap, ok = p.snapshotsFor(srv, cred)
			refreshed = true
			continue
		}
		if reason, invalid := snap.invalidTools[toolName]; invalid {
			p.logger().Warn("mcp tool schema invalid", "server", srv.ID, "tool", toolName, "reason", reason)
			if hasParamHeader {
				return headerMismatch("Mcp-Param headers do not match the request body")
			}
			return nil
		}
		expectations, mapped := paramExpectations(snap, toolName, params["arguments"])
		if !mapped {
			if !hasParamHeader {
				return nil
			}
			if refreshed {
				return headerMismatch("Mcp-Param headers do not match the request body")
			}
			if !p.refreshEntrySnapshot(ctx, srv, cred) {
				p.logger().Warn("mcp param header snapshot refresh failed", "server", srv.ID)
				return upstreamUnavailable()
			}
			_, snap, ok = p.snapshotsFor(srv, cred)
			refreshed = true
			continue
		}
		allowed := make(map[string]bool, len(expectations))
		for _, exp := range expectations {
			allowed[strings.ToLower(exp.headerName)] = true
		}
		for name := range header {
			lower := strings.ToLower(name)
			if strings.HasPrefix(lower, strings.ToLower(paramHeaderPrefix)) && !allowed[lower] {
				return headerMismatch("Mcp-Param headers do not match the request body")
			}
		}
		for _, exp := range expectations {
			values := headerValuesFold(header, exp.headerName)
			if !exp.present {
				if len(values) > 0 {
					return headerMismatch("Mcp-Param headers do not match the request body")
				}
				continue
			}
			if !exp.valid || len(values) != 1 {
				return headerMismatch("Mcp-Param headers do not match the request body")
			}
			decoded, decodedOK := decodeParamHeader(values[0])
			if !decodedOK || decoded != exp.value {
				return headerMismatch("Mcp-Param headers do not match the request body")
			}
		}
		return nil
	}
}

// snapshotCache is the LRU map of tools/list snapshots keyed by server,
// account and credential fingerprint.
type snapshotCache struct {
	mu       sync.Mutex
	capacity int
	tick     uint64
	entries  map[string]*snapshotCacheEntry
}

type snapshotCacheEntry struct {
	raw      *toolSnapshot
	external *toolSnapshot
	lastAt   uint64
}

func newSnapshotCache(capacity int) *snapshotCache {
	if capacity <= 0 {
		capacity = defaultSnapshotCapacity
	}
	return &snapshotCache{capacity: capacity, entries: map[string]*snapshotCacheEntry{}}
}

func (c *snapshotCache) getPair(key string) (raw, external *toolSnapshot, ok bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	entry, ok := c.entries[key]
	if !ok {
		return nil, nil, false
	}
	c.tick++
	entry.lastAt = c.tick
	return entry.raw, entry.external, true
}

func (c *snapshotCache) get(key string) (*toolSnapshot, bool) {
	raw, external, ok := c.getPair(key)
	if !ok {
		return nil, false
	}
	if external != nil {
		return external, true
	}
	return raw, true
}

func (c *snapshotCache) putPair(key string, raw, external *toolSnapshot) {
	if external == nil {
		external = raw
	}
	if raw == nil {
		raw = external
	}
	if raw == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.tick++
	entry := &snapshotCacheEntry{raw: raw, external: external, lastAt: c.tick}
	if _, exists := c.entries[key]; exists {
		c.entries[key] = entry
		return
	}
	if len(c.entries) >= c.capacity {
		oldestKey := ""
		var oldestTick uint64
		for k, existing := range c.entries {
			if oldestKey == "" || existing.lastAt < oldestTick {
				oldestKey = k
				oldestTick = existing.lastAt
			}
		}
		if oldestKey != "" {
			delete(c.entries, oldestKey)
		}
	}
	c.entries[key] = entry
}

func (c *snapshotCache) put(key string, snap *toolSnapshot) {
	if snap == nil {
		return
	}
	c.putPair(key, snap, snap)
}

func (c *snapshotCache) len() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.entries)
}

// snapshotConfigDigest folds the server configuration into the credential
// fingerprint so a URL/header/auth-mode/plugin-binding change invalidates
// cached snapshots.
func snapshotConfigDigest(srv store.McpServerRow) string {
	h := sha256.New()
	parts := []string{srv.ID, srv.URL, srv.Headers, srv.AuthMode}
	pluginIDs := append([]string(nil), srv.PluginIDs...)
	sort.Strings(pluginIDs)
	parts = append(parts, pluginIDs...)
	for _, part := range parts {
		_, _ = io.WriteString(h, part)
		_, _ = h.Write([]byte{0})
	}
	return hex.EncodeToString(h.Sum(nil))
}

// credentialFingerprint hashes only the credential values actually sent
// upstream (api key or oauth header names/values) together with the server
// config digest. Raw secrets never leave this function.
func credentialFingerprint(srv store.McpServerRow, cred credential) string {
	h := sha256.New()
	_, _ = io.WriteString(h, snapshotConfigDigest(srv))
	_, _ = h.Write([]byte{0})
	if cred.oauth {
		names := make([]string, 0, len(cred.headers))
		for name := range cred.headers {
			names = append(names, name)
		}
		sort.Strings(names)
		for _, name := range names {
			_, _ = io.WriteString(h, strings.ToLower(name))
			_, _ = h.Write([]byte{'='})
			_, _ = io.WriteString(h, cred.headers[name])
			_, _ = h.Write([]byte{0})
		}
	} else {
		_, _ = io.WriteString(h, cred.key)
	}
	return hex.EncodeToString(h.Sum(nil))
}

// snapshotCacheKey keeps accounts and credentials apart: a private tools/list
// result must never be reused for another account or another credential.
func snapshotCacheKey(srv store.McpServerRow, cred credential) string {
	return srv.ID + "\x00" + cred.accountID + "\x00" + credentialFingerprint(srv, cred)
}

func (p *Proxy) snapshotCache() *snapshotCache {
	p.snapshotsOnce.Do(func() {
		if p.snapshots == nil {
			p.snapshots = newSnapshotCache(defaultSnapshotCapacity)
		}
	})
	return p.snapshots
}

func (p *Proxy) snapshotsFor(srv store.McpServerRow, cred credential) (*toolSnapshot, *toolSnapshot, bool) {
	raw, external, ok := p.snapshotCache().getPair(snapshotCacheKey(srv, cred))
	if !ok {
		return nil, nil, false
	}
	if raw == nil {
		raw = external
	}
	if external == nil {
		external = raw
	}
	return raw, external, true
}

func (p *Proxy) snapshotFor(srv store.McpServerRow, cred credential) (*toolSnapshot, bool) {
	_, external, ok := p.snapshotsFor(srv, cred)
	return external, ok
}

func (p *Proxy) storeSnapshotPair(srv store.McpServerRow, cred credential, requestCursor string, rawPage, externalPage *toolSnapshot) (*toolSnapshot, *toolSnapshot) {
	key := snapshotCacheKey(srv, cred)
	cache := p.snapshotCache()
	if externalPage == nil {
		externalPage = rawPage
	}
	raw, external := rawPage, externalPage
	if requestCursor != "" {
		if existingRaw, existingExternal, ok := cache.getPair(key); ok {
			raw = mergeToolSnapshots(existingRaw, rawPage)
			external = mergeToolSnapshots(existingExternal, externalPage)
		}
	}
	cache.putPair(key, raw, external)
	p.logInvalidTools(srv.ID, rawPage)
	if externalPage != rawPage {
		p.logInvalidTools(srv.ID, externalPage)
	}
	return raw, external
}

func (p *Proxy) storeSnapshot(srv store.McpServerRow, cred credential, requestCursor string, page *toolSnapshot) *toolSnapshot {
	_, external := p.storeSnapshotPair(srv, cred, requestCursor, page, page)
	return external
}

func (p *Proxy) logInvalidTools(serverID string, page *toolSnapshot) {
	if page == nil || len(page.invalidTools) == 0 {
		return
	}
	names := make([]string, 0, len(page.invalidTools))
	for name := range page.invalidTools {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		p.logger().Warn("mcp tool schema invalid", "server", serverID, "tool", name, "reason", page.invalidTools[name])
	}
}

// updateToolsListSnapshot parses one upstream tools/list response body, stores
// the raw snapshot and, when the catalog hook produced an external result, the
// external snapshot used for entry validation.
func (p *Proxy) updateToolsListSnapshot(srv store.McpServerRow, cred credential, requestCursor string, body []byte, externalResult json.RawMessage, externalOK bool) {
	var envelope map[string]json.RawMessage
	if err := json.Unmarshal(body, &envelope); err != nil || envelope == nil {
		p.logger().Warn("mcp tools/list snapshot parse failed", "server", srv.ID, "reason", "invalid_json")
		return
	}
	if _, hasError := envelope["error"]; hasError {
		return
	}
	rawResult, ok := envelope["result"]
	if !ok {
		return
	}
	rawPage, err := parseToolListResult(rawResult)
	if err != nil {
		p.logger().Warn("mcp tools/list snapshot parse failed", "server", srv.ID, "reason", "invalid_result")
		return
	}
	externalPage := rawPage
	if externalOK && len(bytes.TrimSpace(externalResult)) > 0 {
		parsed, err := parseToolListResult(externalResult)
		if err != nil {
			p.logger().Warn("mcp tools/list snapshot parse failed", "server", srv.ID, "reason", "invalid_external_result")
		} else {
			externalPage = parsed
		}
	}
	p.storeSnapshotPair(srv, cred, requestCursor, rawPage, externalPage)
}

// requestCursorOf extracts params.cursor from a request body's params.
func requestCursorOf(params json.RawMessage) string {
	if len(bytes.TrimSpace(params)) == 0 {
		return ""
	}
	var obj map[string]json.RawMessage
	if err := json.Unmarshal(params, &obj); err != nil || obj == nil {
		return ""
	}
	var cursor string
	if err := json.Unmarshal(obj["cursor"], &cursor); err != nil {
		return ""
	}
	return strings.TrimSpace(cursor)
}

// isHeaderMismatchBody reports whether a buffered JSON body is a JSON-RPC
// error with code -32001 (HeaderMismatch).
func isHeaderMismatchBody(body []byte) bool {
	var envelope struct {
		Error json.RawMessage `json:"error"`
	}
	if err := json.Unmarshal(body, &envelope); err != nil {
		return false
	}
	if len(bytes.TrimSpace(envelope.Error)) == 0 {
		return false
	}
	var errObj struct {
		Code int `json:"code"`
	}
	if err := json.Unmarshal(envelope.Error, &errObj); err != nil {
		return false
	}
	return errObj.Code == codeHeaderMismatch || errObj.Code == codeUpstreamHeaderMismatch
}
