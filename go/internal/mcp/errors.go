package mcp

// errors.go owns every proxy-generated JSON-RPC error: one place for the
// codes, the HTTP status that carries them, and the wire shape. Upstream
// 4xx/5xx bodies stay untouched (see proxy.go); only errors the proxy itself
// decides on are built here.

import (
	"bytes"
	"encoding/json"
	"net/http"

	sdk "github.com/modelcontextprotocol/go-sdk/mcp"
)

const (
	// ModernProtocolVersion is the stateless MCP protocol this gateway
	// speaks on its modern entry.
	ModernProtocolVersion = "2026-07-28"

	// HeaderProtocolVersion carries the negotiated protocol on every POST.
	HeaderProtocolVersion = "MCP-Protocol-Version"
	// HeaderMethod must equal the JSON-RPC method in the body.
	HeaderMethod = "Mcp-Method"
	// HeaderName must equal the called tool/prompt name or resource URI.
	HeaderName = "Mcp-Name"
	// HeaderSessionID is the legacy era's opaque session key. The gateway
	// mints its own value and never forwards a client-held one for modern
	// requests.
	HeaderSessionID = "Mcp-Session-Id"

	// MetaKeyProtocolVersion and MetaKeyClientCapabilities live inside
	// params._meta for modern requests.
	MetaKeyProtocolVersion    = sdk.MetaKeyProtocolVersion
	MetaKeyClientCapabilities = sdk.MetaKeyClientCapabilities
)

// legacyProtocolVersions are the initialize-era versions the gateway accepts.
// The order is also the order data.supported advertises them.
var legacyProtocolVersions = []string{
	"2025-11-25",
	"2025-06-18",
	"2025-03-26",
	"2024-11-05",
}

// supportedProtocolVersions is the full list data.supported advertises:
// the modern version first, then every legacy version.
var supportedProtocolVersions = []string{
	ModernProtocolVersion,
	"2025-11-25",
	"2025-06-18",
	"2025-03-26",
	"2024-11-05",
}

const (
	// JSON-RPC reserved codes (JSON-RPC 2.0 / MCP 2026-07-28).
	codeParseError     = -32700
	codeInvalidRequest = -32600
	codeInvalidParams  = -32602
	codeInternalError  = -32603

	// Proxy-generated codes outside the reserved JSON-RPC range. They are
	// stable: tests and clients match them, so keep them in this file.
	codeServerNotFound             = -32004
	codeHeaderMismatch             = sdk.CodeHeaderMismatch
	codeUnsupportedProtocolVersion = sdk.CodeUnsupportedProtocolVersion
	codeUpstreamUnavailable        = -32030
	codeMissingCredential          = -32031

	// Upstream HeaderMismatch code that triggers a snapshot refresh; the
	// entry-side mismatch keeps sdk.CodeHeaderMismatch (-32020).
	codeUpstreamHeaderMismatch = -32001
)

func isLegacyProtocolVersion(v string) bool {
	for _, known := range legacyProtocolVersions {
		if v == known {
			return true
		}
	}
	return false
}

// supportedVersionList returns a fresh copy so no caller can mutate the
// advertised list.
func supportedVersionList() []string {
	out := make([]string, len(supportedProtocolVersions))
	copy(out, supportedProtocolVersions)
	return out
}

// rpcID keeps the request's id verbatim. A missing id (parse errors and
// notifications) answers null, the JSON-RPC shape clients expect.
func rpcID(raw json.RawMessage) json.RawMessage {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || string(trimmed) == "null" {
		return json.RawMessage("null")
	}
	return raw
}

// writeRPCError writes one proxy-owned error envelope
// {jsonrpc:"2.0",id:...,error:{code,message,data}} and fixes the HTTP status.
// Message text is built by the proxy only, never from upstream bodies or
// credential values.
func writeRPCError(w http.ResponseWriter, status int, id json.RawMessage, code int, message string, data any) {
	errObj := map[string]any{"code": code, "message": message}
	if data != nil {
		errObj["data"] = data
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"jsonrpc": "2.0",
		"id":      rpcID(id),
		"error":   errObj,
	})
}

// writeAccepted answers a JSON-RPC notification: 202 with an empty body and
// no upstream traffic (design §4.1).
func writeAccepted(w http.ResponseWriter) {
	w.WriteHeader(http.StatusAccepted)
}
