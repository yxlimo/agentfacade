package main

import (
	"context"
	"encoding/json"
	"slices"
	"strings"

	"agentfacade/internal/httpapi"
	"agentfacade/internal/store"
)

// mcpServerReadFace is the store read face the public MCP list needs. Keeping
// it narrow means the adapter judgement can be tested against a real store
// without dragging the admin service into this wiring file
type mcpServerReadFace interface {
	ListMcpServers(ctx context.Context) ([]store.McpServerRow, error)
	ListProviders(ctx context.Context) ([]store.ProviderRow, error)
	GetSecret(ctx context.Context, id string) (store.SecretRow, bool, error)
}

type mcpServerListerAdapter struct {
	store mcpServerReadFace
}

// mcpServerListerOf adapts the store onto httpapi's McpServerLister face. A nil
// store answers nil so the handler keeps serving the honest empty list
func mcpServerListerOf(st *store.Store) httpapi.McpServerLister {
	if st == nil {
		return nil
	}
	return mcpServerListerAdapter{store: st}
}

// ListAvailableMcpServers projects the store rows onto the public list. The
// judgement stays read-only by design: it never calls an OAuth plugin, never
// refreshes or validates a token, and never probes an upstream, so an expired
// but still stored OAuth session keeps its server listed and the per-server
// proxy entry is where that failure surfaces
func (a mcpServerListerAdapter) ListAvailableMcpServers(ctx context.Context) ([]httpapi.McpServerInfo, error) {
	servers, err := a.store.ListMcpServers(ctx)
	if err != nil {
		return nil, err
	}
	providers, err := a.store.ListProviders(ctx)
	if err != nil {
		return nil, err
	}
	accountsByServer := map[string][]store.ProviderRow{}
	for _, row := range providers {
		if row.Enabled {
			accountsByServer[row.Platform] = append(accountsByServer[row.Platform], row)
		}
	}
	slices.SortFunc(servers, func(x, y store.McpServerRow) int {
		switch {
		case x.ID < y.ID:
			return -1
		case x.ID > y.ID:
			return 1
		default:
			return 0
		}
	})
	out := []httpapi.McpServerInfo{}
	for _, srv := range servers {
		// Builtin servers back the built-in tools and are never public MCP
		// entries, and a disabled server must not be advertised to clients
		if !srv.Enabled || srv.Builtin {
			continue
		}
		available, err := a.serverCredentialed(ctx, srv, accountsByServer[srv.ID])
		if err != nil {
			return nil, err
		}
		if !available {
			continue
		}
		out = append(out, httpapi.McpServerInfo{ID: srv.ID, Name: srv.Label})
	}
	return out, nil
}

// serverCredentialed reports whether at least one enabled account carries the
// credential its auth mode needs. It is a presence check only — content past
// the non-empty judgement is deliberately never inspected for oauth servers
func (a mcpServerListerAdapter) serverCredentialed(ctx context.Context, srv store.McpServerRow, accounts []store.ProviderRow) (bool, error) {
	switch strings.TrimSpace(srv.AuthMode) {
	case "oauth":
		for _, acct := range accounts {
			rec, found, err := a.store.GetSecret(ctx, "session:provider:"+acct.ID)
			if err != nil {
				return false, err
			}
			if found && strings.TrimSpace(rec.Data) != "" {
				return true, nil
			}
		}
		return false, nil
	case "", "api_key":
		for _, acct := range accounts {
			key, err := a.accountAPIKey(ctx, acct.ID)
			if err != nil {
				return false, err
			}
			if key != "" {
				return true, nil
			}
		}
		return false, nil
	default:
		// An auth mode with no presence rule here cannot be advertised as
		// available, so the server stays out of the public list
		return false, nil
	}
}

// accountAPIKey mirrors the MCP proxy apiKeyOf semantics: the key slot is a
// JSON object and a non-blank apiKey/value string is the credential, while a
// broken row reads as no key rather than an error
func (a mcpServerListerAdapter) accountAPIKey(ctx context.Context, accountID string) (string, error) {
	rec, found, err := a.store.GetSecret(ctx, "key:provider:"+accountID+":key")
	if err != nil || !found {
		return "", err
	}
	var values map[string]any
	if err := json.Unmarshal([]byte(rec.Data), &values); err != nil {
		return "", nil
	}
	for _, field := range []string{"apiKey", "value"} {
		if v, ok := values[field].(string); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v), nil
		}
	}
	return "", nil
}
