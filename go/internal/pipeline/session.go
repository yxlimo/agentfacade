// Session extraction, header-template rendering, and the client-header
// deny-list passthrough for the forward path.
//
// TS correspondence (verbatim translations, no invented behavior):
//
//   - session extraction: 旧 TS 版/lib/system/session-id.ts
//     (SESSION_HEADERS fixed chain + SESSION_HEADER custom headers appended
//     after the built-ins, body fallbacks prompt_cache_key then
//     metadata.user_id via userIdSession).
//   - header templates: 旧 TS 版/lib/system/header-templates.ts
//     (SESSION_PLACEHOLDER, usesSession, renderHeaderTemplates,
//     parseStoredHeaders, missingSessionMessage).
//   - client passthrough: 旧 TS 版/lib/system/forward-headers.ts
//     (clientForwardHeaders deny-list + 200-char truncation).
//   - injection order: 旧 TS 版/lib/system/header-injection.ts
//     (resolveForwardedHeaders: deny-list passthrough first, then templates
//     overwrite by lower-cased name; a {session-id} template with no
//     session fails the whole request BEFORE any upstream round trip).
//
// The session id belongs to the client: logging here records only the
// source, never the id value (TS extractSessionKey discipline; the only
// other sanctioned fingerprint is sessionKeyFingerprint's 8-char hash,
// which this slice does not need because nothing beyond the source is
// logged).
package pipeline

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"unicode/utf8"

	"agentfacade/internal/headers"
)

// SessionHeaders is the built-in session-header chain, most specific
// first. Order is routing-affinity semantics (TS session-id.ts: "the one
// list") — do not reorder casually.
//
// agentfacade-session-id leads the chain: the gateway's own extension sends
// it on our own platform line and it always carries the session the request
// really belongs to. It has to beat the generic client headers because
// pi-subagents rewrites x-session-id and x-session-affinity to the PARENT
// session id (so the child keeps hitting the parent's prompt cache) — a
// chain that reads them first files the subagent's usage under the parent.
// (Deliberate deviation from TS, which kept agentfacade_session_id last as a
// fallback only; the hyphenated header is written by our extension and is
// strictly more accurate than the rewritten generic ones.)
//
// x-pi-session-id stays before x-session-affinity for the same
// parent-rewrite reason, and x-session-id before the bare
// session-id/session_id spellings. The underscore agentfacade_session_id
// stays last, a legacy fallback only.
var SessionHeaders = []string{
	"agentfacade-session-id",
	"x-claude-code-session-id",
	"x-opencode-session-id",
	"x-opencode-session",
	"x-pi-session-id",
	"x-session-id",
	"session-id",
	"session_id",
	"x-session-affinity",
	"x-client-request-id",
	"agentfacade_session_id",
}

// sessionHeaderChain is the full lookup chain: built-ins first, then the
// custom names (appended, never replacing), each name at most once
// (TS headerChain).
func sessionHeaderChain(custom []string) []string {
	names := append([]string{}, SessionHeaders...)
	for _, name := range custom {
		seen := false
		for _, n := range names {
			if n == name {
				seen = true
				break
			}
		}
		if !seen {
			names = append(names, name)
		}
	}
	return names
}

// SessionKey is a session id found in a request, and where it came from
// (TS SessionKey: source is `header:<name>` or `body:<key>`).
type SessionKey struct {
	ID     string
	Source string
}

// extractSessionKey walks headers first, then the body (TS
// sessionIdFrom/extractSessionKey). headers is the client's raw header
// bag keyed by any case (lookup is case-insensitive; value arrays join
// like TS headerOf's first-string rule... see cleanHeaderValue). body is
// the raw client JSON (may be nil/empty — body fallbacks then miss).
// custom is the parsed SESSION_HEADER setting (appended after built-ins).
func extractSessionKey(headers map[string][]string, body []byte, custom []string) (SessionKey, bool) {
	for _, name := range sessionHeaderChain(custom) {
		if v, present := headerValue(headers, name); present {
			if id, ok := cleanSessionID(v); ok {
				return SessionKey{ID: id, Source: "header:" + name}, true
			}
		}
	}
	// Body fallbacks (TS: prompt_cache_key, then metadata.user_id).
	var raw map[string]json.RawMessage
	if len(bytes.TrimSpace(body)) > 0 && json.Unmarshal(body, &raw) == nil {
		if id, ok := cleanSessionID(rawString(raw["prompt_cache_key"])); ok {
			return SessionKey{ID: id, Source: "body:prompt_cache_key"}, true
		}
		if id, ok := userIDSession(raw["metadata"]); ok {
			return SessionKey{ID: id, Source: "body:metadata.user_id"}, true
		}
	}
	return SessionKey{}, false
}

// headerValue returns the first string value whose key matches name
// case-insensitively (TS headerOf). For a value array it returns the
// first string element — Go's http.Header stores []string already, so
// the first element is that string; an empty slice misses.
func headerValue(headers map[string][]string, name string) (string, bool) {
	for k, vs := range headers {
		if !strings.EqualFold(k, name) {
			continue
		}
		if len(vs) == 0 {
			return "", false
		}
		return vs[0], true
	}
	return "", false
}

// cleanSessionID is TS clean(): trim; empty, over 256 chars, or carrying
// a control char is not an id (the chain moves on, nothing is rejected
// or truncated).
func cleanSessionID(v string) (string, bool) {
	id := strings.TrimSpace(v)
	if id == "" || utf8.RuneCountInString(id) > 256 {
		return "", false
	}
	for _, r := range id {
		if r < 0x20 || r == 0x7f {
			return "", false
		}
	}
	return id, true
}

// userIDSession mirrors TS userIdSession: metadata.user_id carries the
// session either as a JSON document with session_id, or as the older
// `..._session_<uuid>` suffix (last segment wins).
func userIDSession(metadataRaw json.RawMessage) (string, bool) {
	if len(metadataRaw) == 0 {
		return "", false
	}
	var meta struct {
		UserID any `json:"user_id"`
	}
	if json.Unmarshal(metadataRaw, &meta) != nil {
		return "", false
	}
	userID, ok := meta.UserID.(string)
	if !ok {
		return "", false
	}
	trimmed := strings.TrimSpace(userID)
	if trimmed == "" {
		return "", false
	}
	// Shape 1: a JSON document with a session_id field inside.
	if strings.HasPrefix(trimmed, "{") {
		// Decode into a generic map so non-object JSON correctly misses
		// (TS: parsed not an object → null). TS reads only session_id
		// (clean(parsed.session_id)) — keep that exact field, do not widen.
		var generic any
		if err := json.Unmarshal([]byte(trimmed), &generic); err != nil {
			return "", false
		}
		obj, ok := generic.(map[string]any)
		if !ok {
			return "", false
		}
		sid, _ := obj["session_id"].(string)
		return cleanSessionID(sid)
	}
	// Shape 2: the older `..._session_<uuid>` suffix. The last segment wins.
	marker := strings.LastIndex(trimmed, "_session_")
	if marker == -1 {
		return "", false
	}
	return cleanSessionID(trimmed[marker+len("_session_"):])
}

// rawString decodes a JSON string value; anything else misses (TS
// clean() requires typeof string).
func rawString(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var s string
	if json.Unmarshal(raw, &s) != nil {
		return ""
	}
	return s
}

// ── header templates (TS header-templates.ts) ──────────────────────────

// SessionPlaceholder is the session placeholder shared by header templates;
// every other {...} is a literal (TS SESSION_PLACEHOLDER).
const SessionPlaceholder = headers.SessionPlaceholder

// HeaderTemplate is one platform header template (TS HeaderTemplate):
// name is an RFC 7230 token, value may carry {session-id} / {api-key}.
type HeaderTemplate = headers.Template

// UsesSession reports whether the template value carries the session
// placeholder (TS usesSession).
func UsesSession(t HeaderTemplate) bool {
	return headers.UsesSession(t)
}

// RenderHeaderTemplates renders a whole template list, order preserved
// (TS renderHeaderTemplates). A false hasSession leaves the placeholder in
// place — the injection path rejects "template needs a session but none
// was found" before rendering, this function never decides that.
func RenderHeaderTemplates(templates []HeaderTemplate, sessionID string, hasSession bool) []HeaderTemplate {
	return headers.Render(templates, headers.Vars{
		SessionID:  sessionID,
		HasSession: hasSession,
	})
}

// ParseStoredHeaders reads the platform.headers JSON column into a
// template list (TS parseStoredHeaders): bad data reads as empty, never
// fails the platform. Accepts both a JSON string and an already-decoded
// value... this Go slice only ever sees the stored string column, so the
// input is the raw column string.
func ParseStoredHeaders(raw string) []HeaderTemplate {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil
	}
	var items []struct {
		Name  any `json:"name"`
		Value any `json:"value"`
	}
	if err := json.Unmarshal([]byte(raw), &items); err != nil {
		return nil
	}
	out := make([]HeaderTemplate, 0, len(items))
	for _, item := range items {
		name, nok := item.Name.(string)
		value, vok := item.Value.(string)
		if nok && vok {
			out = append(out, HeaderTemplate{Name: name, Value: value})
		}
	}
	return out
}

// MissingSessionMessage is the 400 body when a {session-id} template
// cannot be rendered (TS missingSessionMessage, verbatim).
func MissingSessionMessage(label, headerName string) string {
	return "平台「" + label + "」的头 " + headerName + " 需要会话标识，但这次请求里取不到。" +
		"已试过：内置会话头、全局设置 SESSION_HEADER 指定的头、请求体里的会话字段。" +
		"请在客户端带上会话头，或配置 SESSION_HEADER；" +
		"也可以把这个头模板里的 " + SessionPlaceholder + " 去掉，改成固定值。"
}

// ── client header passthrough (TS forward-headers.ts) ──────────────────

// gatewayOwnHeaders is the deny-list (TS GATEWAY_OWN_HEADERS): headers
// the gateway replaces or owns itself never pass through. Hop-by-hop
// headers head the tail of the list.
var gatewayOwnHeaders = map[string]bool{
	"authorization":       true,
	"x-api-key":           true,
	"host":                true,
	"content-length":      true,
	"cookie":              true,
	"accept-encoding":     true,
	"connection":          true,
	"keep-alive":          true,
	"proxy-authorization": true,
	"proxy-authenticate":  true,
	"te":                  true,
	"trailer":             true,
	"transfer-encoding":   true,
	"upgrade":             true,
}

const maxForwardHeaderValue = 200

// clientForwardHeaders returns the client headers an open platform may
// see: verbatim, minus the deny-list and every agentfacade_*/agentfacade-* internal
// header; names lower-cased, multi-value joined ", ", values truncated
// at 200 (TS clientForwardHeaders).
func clientForwardHeaders(headers map[string][]string) map[string]string {
	out := map[string]string{}
	for name, values := range headers {
		key := strings.ToLower(name)
		if gatewayOwnHeaders[key] {
			continue
		}
		// Both spellings: the gateway's own prefix header is agentfacade_
		// (SessionHeaders), while other internal headers (e.g.
		// agentfacade-session-name) use the hyphen form. Neither may reach
		// the upstream and disturb its fingerprint alignment
		// (TS forward-headers.ts).
		if strings.HasPrefix(key, "agentfacade_") || strings.HasPrefix(key, "agentfacade-") {
			continue
		}
		text := strings.Join(values, ", ")
		if text == "" {
			continue
		}
		r := []rune(text)
		if len(r) > maxForwardHeaderValue {
			text = string(r[:maxForwardHeaderValue])
		}
		out[key] = text
	}
	return out
}

// ── injection (TS header-injection.ts resolveForwardedHeaders) ─────────

// MissingSessionError is the typed pre-round-trip failure: a
// {session-id} template exists but no session could be extracted.
// Status is always 400; Message is the TS missingSessionMessage body.
// It is terminal (routing must not try the next candidate — every
// candidate on this platform fails the same way, and TS rejects before
// selection degradation; see TagFailure).
type MissingSessionError struct {
	Message string
}

func (e *MissingSessionError) Error() string { return e.Message }

// applyForwardedHeaders merges the three header layers onto the outgoing
// request in TS order (resolveForwardedHeaders + attributionHeaders):
//
//  1. client passthrough (deny-list, lower-cased names) — lowest;
//  2. platform header templates in order, overwriting same-lower-name
//     passthrough entries; {session-id} expands only here;
//  3. gateway-owned Content-Type/Accept/Authorization already on hdr
//     (untouched — the deny-list already kept the client's copies out);
//  4. attribution: x-request-id + x-account-id last (TS
//     attributionHeaders puts them after forwardedHeaders so a client
//     header of the same name cannot shadow them).
//
// A {session-id} template with no extractable session returns
// *MissingSessionError before anything is written. No templates means
// passthrough + attribution only (TS: templates empty → forwarded as-is).
func applyForwardedHeaders(ctx context.Context, hdr http.Header, up Upstream, body []byte) error {
	custom := up.SessionCustom
	if custom == nil {
		custom = parseSessionHeaderSetting(os.Getenv("SESSION_HEADER"))
	}
	clientHeaders := up.Forwarded
	if len(clientHeaders) == 0 {
		clientHeaders = clientHeadersFromContext(ctx)
	}
	forwarded := clientForwardHeaders(clientHeaders)
	var sessionID string
	hasSession := false
	if len(up.Headers) > 0 {
		if needed, ok := firstSessionTemplate(up.Headers); ok {
			key, found := extractSessionKey(clientHeaders, body, custom)
			if !found {
				label := up.PlatformLabel
				if label == "" {
					label = up.PlatformID
				}
				id := up.PlatformID
				logForwardMissingSession(id, label, needed.Name)
				return &MissingSessionError{Message: MissingSessionMessage(label, needed.Name)}
			}
			sessionID = key.ID
			hasSession = true
			// 日志只记 source，不记会话值（TS header-injection.ts）。
			logForwardSessionSource(up.PlatformID, needed.Name, key.Source)
		}
		for _, item := range headers.Render(up.Headers, headers.Vars{
			SessionID:  sessionID,
			HasSession: hasSession,
			APIKey:     up.APIKey,
			HasAPIKey:  up.APIKey != "",
		}) {
			forwarded[strings.ToLower(item.Name)] = item.Value
		}
	}

	// Merge: passthrough + templates into hdr, layered UNDER the
	// gateway-set Content-Type/Accept/Authorization (a template naming
	// one of those must not shadow the gateway's own values — TS sends
	// its own Authorization from the account key after this layer).
	owned := map[string]string{}
	for _, name := range []string{"Content-Type", "Accept", "Authorization"} {
		if v := hdr.Get(name); v != "" {
			owned[strings.ToLower(name)] = v
		}
	}
	for name, value := range forwarded {
		if _, isOwned := owned[name]; isOwned {
			continue
		}
		hdr.Set(name, value)
	}
	for name, value := range owned {
		hdr.Set(name, value)
	}

	// Attribution last (TS attributionHeaders): a fresh request id per
	// attempt plus the account id — a client header of the same name
	// cannot shadow them.
	hdr.Set("x-request-id", newRequestID())
	if up.AccountID != "" {
		hdr.Set("x-account-id", up.AccountID)
	}
	return nil
}

// firstSessionTemplate returns the first template that uses the
// {session-id} placeholder (TS templates.find(usesSession)).
func firstSessionTemplate(templates []HeaderTemplate) (HeaderTemplate, bool) {
	for _, t := range templates {
		if UsesSession(t) {
			return t, true
		}
	}
	return HeaderTemplate{}, false
}

// Custom session header names ride on Upstream.SessionCustom (Catalog
// stamps env > DB resolved names per Candidates build); direct Forward
// callers fall back to the env read in applyForwardedHeaders. The parse
// itself is parseSessionHeaderSetting below (TS customHeaderNames).

// parseSessionHeaderSetting is TS customHeaderNames' pure core:
// split on ',', trim, drop names clean() rejects (empty/blank/>256/
// control chars — a broken setting must not break the request).
func parseSessionHeaderSetting(raw string) []string {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	var out []string
	for _, part := range strings.Split(raw, ",") {
		name := strings.TrimSpace(part)
		if _, ok := cleanSessionID(name); ok {
			out = append(out, name)
		}
	}
	return out
}

// newRequestID mints the per-attempt attribution id (TS randomUUID()).
func newRequestID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return ""
	}
	return hex.EncodeToString(b[:])
}

// Session logging: source only, never the id value (TS
// header-injection.ts logs). slog default — pipeline has no logger field
// today; httpapi owns the request log.
func logForwardMissingSession(platformID, label, headerName string) {
	slog.Info("[PLATFORM-HEADERS] 平台 " + platformID + " 的头 " + headerName + " 需要会话标识，取不到，返回 400")
}

func logForwardSessionSource(platformID, headerName, source string) {
	slog.Info("[PLATFORM-HEADERS] 平台 " + platformID + " 的头 " + headerName + " source=" + source)
}

// ── client header bag in ctx ───────────────────────────────────────────

type headerBagCtxKey struct{}

// WithClientHeaders binds the client's raw header bag so preparePeek can
// run the deny-list passthrough + session extraction (httpapi sets it
// per request; direct Forward callers leave it unset → passthrough reads
// empty, templates render against body-only session sources).
func WithClientHeaders(ctx context.Context, headers map[string][]string) context.Context {
	if ctx == nil || len(headers) == 0 {
		return ctx
	}
	return context.WithValue(ctx, headerBagCtxKey{}, headers)
}

func clientHeadersFromContext(ctx context.Context) map[string][]string {
	if ctx == nil {
		return nil
	}
	if v, ok := ctx.Value(headerBagCtxKey{}).(map[string][]string); ok {
		return v
	}
	return nil
}
