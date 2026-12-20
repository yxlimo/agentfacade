package admin

// mcp_auth_mode.go drops the credentials an MCP server's previous auth mode
// left behind when the mode flips (design §5.3 last paragraph). Switching to
// oauth removes the account API keys; switching to api_key removes the OAuth
// session rows and client registrations. Either way the retired material must
// be unusable before the new mode is persisted, so a stale token can never
// ride along with the new mode.

import (
	"context"
	"errors"
	"strings"

	"agentfacade/internal/store"
)

// oauth plugin store keys (mcp-oauth README): the session lives under the
// standard session:provider slot, client registrations under oauth:client.
const (
	oauthSessionPrefix = "session:provider:"
	oauthClientPrefix  = "oauth:client:"
	apiKeySecretPrefix = "key:provider:"
)

// mcpAuthModeStore is the optional store face the mode switch needs. The
// mcpStore interface stays read-mostly; a store without these methods (test
// fakes) simply skips the cleanup.
type mcpAuthModeStore interface {
	ListSecrets(ctx context.Context, prefix string) ([]store.SecretRow, error)
	DeleteSecret(ctx context.Context, id string) (int, error)
	DeleteCache(ctx context.Context, id string) (int, error)
	ListCacheByPrefix(ctx context.Context, prefix string) ([]store.CacheRow, error)
}

// clearMcpAuthModeArtifacts removes the OAuth session, OAuth client
// registrations and (when switching to oauth) the API key secrets of every
// account under platformID. A store without the delete face is refused rather
// than skipped: switching the mode while the old token stays put is the exact
// residue this cleanup exists to prevent.
func (s *service) clearMcpAuthModeArtifacts(ctx context.Context, st mcpStore, platformID, nextMode string) error {
	cleanser, ok := st.(mcpAuthModeStore)
	if !ok {
		return errors.New("admin: mcp credential store cannot delete rows")
	}
	providers, err := st.ListProviders(ctx)
	if err != nil {
		return err
	}
	for _, row := range providers {
		if row.Platform != platformID {
			continue
		}
		if nextMode == "oauth" {
			// host.store writes the key both as a secret and as an
			// account-scoped cache row, so both spellings are cleared.
			secrets, err := cleanser.ListSecrets(ctx, apiKeySecretPrefix+row.ID+":")
			if err != nil {
				return err
			}
			for _, secret := range secrets {
				if _, err := cleanser.DeleteSecret(ctx, secret.ID); err != nil {
					return err
				}
			}
		}
		for _, id := range []string{
			oauthSessionPrefix + row.ID,
			pluginScopedCacheKey(row.ID, oauthSessionPrefix+row.ID),
		} {
			if _, err := cleanser.DeleteSecret(ctx, id); err != nil {
				return err
			}
			if _, err := cleanser.DeleteCache(ctx, id); err != nil {
				return err
			}
		}
		// Client registrations are bound to the issuer, so they are dropped
		// wholesale: reusing a registration across a mode/config change is
		// exactly the residue this cleanup exists to prevent.
		rows, err := cleanser.ListCacheByPrefix(ctx, pluginScopedCacheKey(row.ID, oauthClientPrefix))
		if err != nil {
			return err
		}
		for _, cached := range rows {
			if _, err := cleanser.DeleteCache(ctx, cached.ID); err != nil {
				return err
			}
		}
	}
	return nil
}

// pluginScopedCacheKey mirrors the host's account-scoped cache spelling
// (accountID + ":" + key, cmd/server pluginStore).
func pluginScopedCacheKey(accountID, key string) string {
	if accountID == "" {
		return key
	}
	return accountID + ":" + key
}

// mcpAuthModeSwitched reports whether the update changes the auth mode.
func mcpAuthModeSwitched(from, to string) bool {
	return strings.TrimSpace(from) != strings.TrimSpace(to)
}
