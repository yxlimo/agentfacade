// Package kinds is the platform kind taxonomy after the
// kind/protocol decoupling: a platform kind names who backs the row
// (the open "api" kind or a plugin manifest entry kind), never a wire
// protocol. Protocols (responses/messages/chat/gemini) live on the
// platform row's bases and default_protocol, resolved through
// store.ResolvePlatformProtocol; this package deliberately carries no
// protocol mapping any more.
package kinds

import "strings"

// OpenPlatformKind is the kind word of every API open platform row.
const OpenPlatformKind = "api"

// OpenPlatformLabel is the panel label of the open api kind.
const OpenPlatformLabel = "API 开放平台"

// normalize folds a kind word to its stored form.
func normalize(kind string) string {
	return strings.ToLower(strings.TrimSpace(kind))
}

// IsOpenPlatform reports whether kind is the open api platform kind.
func IsOpenPlatform(kind string) bool {
	return normalize(kind) == OpenPlatformKind
}

// IsKnown reports whether kind is a platform kind word at all: the api
// kind or any plugin entry kind. The taxonomy is open (plugin kinds are
// registered by manifests, not by a host table), so any non-empty word
// counts — callers that need a concrete plugin entry exact-match it
// against the loaded manifests instead.
func IsKnown(kind string) bool {
	return normalize(kind) != ""
}

// Label returns the panel label for a kind with a host-known label.
// Only the api kind has one; plugin kinds take their label from the
// manifest entry that registered them, so ok is false for them here.
func Label(kind string) (string, bool) {
	if IsOpenPlatform(kind) {
		return OpenPlatformLabel, true
	}
	return "", false
}
