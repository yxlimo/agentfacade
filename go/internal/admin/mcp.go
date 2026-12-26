package admin

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/mcpoauth/profile"
	"agentfacade/internal/store"
)

// mcpStore is the store face the MCP management RPCs forward to.
// *store.Store satisfies it.
type mcpStore interface {
	ListMcpServers(ctx context.Context) ([]store.McpServerRow, error)
	GetMcpServer(ctx context.Context, id string) (store.McpServerRow, bool, error)
	GetMcpServerByID(ctx context.Context, primaryID int64) (store.McpServerRow, bool, error)
	InsertMcpServer(ctx context.Context, r store.McpServerRow) error
	UpdateMcpServer(ctx context.Context, r store.McpServerRow) error
	RenameMcpServer(ctx context.Context, primaryID int64, r store.McpServerRow) error
	DeleteMcpServer(ctx context.Context, id string) (bool, error)
	GetPlatformFull(ctx context.Context, id string) (store.PlatformRow, bool, error)
	GetProvider(ctx context.Context, id string) (store.ProviderRow, bool, error)
	ListProviders(ctx context.Context) ([]store.ProviderRow, error)
}

func (s *service) mcpStoreOf() mcpStore {
	st, ok := s.deps.Providers.(mcpStore)
	if !ok {
		return nil
	}
	return st
}

const (
	codeMcpServerIDInvalid                 = "MCP_SERVER_ID_INVALID"
	codeMcpServerAlreadyExists             = "MCP_SERVER_ALREADY_EXISTS"
	codeMcpServerNotFound                  = "MCP_SERVER_NOT_FOUND"
	codeMcpServerLabelInvalid              = "MCP_SERVER_LABEL_INVALID"
	codeMcpServerURLInvalid                = "MCP_SERVER_URL_INVALID"
	codeMcpServerAuthModeInvalid           = "MCP_SERVER_AUTH_MODE_INVALID"
	codeMcpServerTimeoutInvalid            = "MCP_SERVER_TIMEOUT_INVALID"
	codeMcpServerMaxBytesInvalid           = "MCP_SERVER_MAX_BYTES_INVALID"
	codeMcpServerWriteFailed               = "MCP_SERVER_WRITE_FAILED"
	codeMcpServerOAuthClientProfileInvalid = "MCP_SERVER_OAUTH_CLIENT_PROFILE_INVALID"
	codeMcpServerIDImmutable               = "MCP_SERVER_ID_IMMUTABLE"
)

const (
	defaultMcpAuthMode         = "api_key"
	defaultMcpTimeoutMs        = int64(30000)
	defaultMcpMaxResponseBytes = int64(10485760)
)

// reservedMcpServerID is the built-in self MCP entry id. It must match
// agentchat.SelfMCPServerID and httpapi's public-list entry.
const reservedMcpServerID = "agentfacade"

// validMcpServerID: the MCP server id is a URL path segment for
// /mcp/{server}; lowercase alnum plus hyphen/underscore, 1..31 chars,
// first character must be alnum. The one reserved id is rejected in
// validateMcpID rather than here so its error keeps the same code family.
func validMcpServerID(id string) bool {
	if len(id) < 1 || len(id) > 31 {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		alnum := (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')
		if i == 0 {
			if !alnum {
				return false
			}
			continue
		}
		if !alnum && c != '-' && c != '_' {
			return false
		}
	}
	return true
}

// validateOAuthClientProfileField maps a caller-supplied profile onto
// its persisted id: blank means the default profile and any other value
// must be one of the built-in profiles, because the gateway can only
// simulate clients it actually defines.
func validateOAuthClientProfileField(raw string) (string, error) {
	normalized, err := profile.Normalize(raw)
	if err != nil {
		return "", adminErr(codeMcpServerOAuthClientProfileInvalid, connect.CodeInvalidArgument,
			fmt.Sprintf("oauth_client_profile %q is not a built-in profile", strings.TrimSpace(raw)))
	}
	return normalized, nil
}
func mcpServerToProto(r store.McpServerRow) *adminv1.McpServer {
	out := &adminv1.McpServer{
		PrimaryId:          r.PrimaryID,
		Id:                 r.ID,
		Label:              r.Label,
		Url:                r.URL,
		AuthMode:           r.AuthMode,
		OauthClientProfile: r.OAuthClientProfile,
		TimeoutMs:          r.TimeoutMs,
		MaxResponseBytes:   r.MaxResponseBytes,
		Enabled:            r.Enabled,
		// Kept for wire compatibility; no row is builtin any more because
		// web tools are not an MCP server
		Builtin:   r.Builtin,
		PluginIds: append([]string(nil), r.PluginIDs...),
		Endpoint:  "/mcp/" + r.ID,
		CreatedAt: r.CreatedAt.UnixMilli(),
		UpdatedAt: r.UpdatedAt.UnixMilli(),
	}
	for _, t := range parseStoredHeaders(r.Headers) {
		out.Headers = append(out.Headers, &adminv1.HeaderTemplate{Name: t.Name, Value: t.Value})
	}
	return out
}

// mcpServerStates derives each MCP server's panel state from the same facts a model platform uses, because the status badge answers the same question on both lists
func (s *service) mcpServerStates(ctx context.Context, st mcpStore, rows []store.McpServerRow) (map[string]adminv1.UpstreamState, error) {
	states := make(map[string]adminv1.UpstreamState, len(rows))
	wanted := make(map[string]bool)
	for _, r := range rows {
		if !r.Enabled {
			states[r.ID] = adminv1.UpstreamState_UPSTREAM_STATE_DISABLED
			continue
		}
		wanted[r.ID] = true
	}
	if len(wanted) == 0 {
		return states, nil
	}
	providers, err := st.ListProviders(ctx)
	if err != nil {
		return nil, err
	}
	accountsByPlatform := make(map[string][]store.ProviderRow)
	for _, p := range providers {
		if wanted[p.Platform] {
			accountsByPlatform[p.Platform] = append(accountsByPlatform[p.Platform], p)
		}
	}
	credsByID := make(map[string][]credentialView)
	if acctSt := s.accountStoreOf(); acctSt != nil {
		for _, list := range accountsByPlatform {
			for _, r := range list {
				creds, err := s.accountCredentials(ctx, acctSt, r)
				if err != nil {
					return nil, err
				}
				credsByID[r.ID] = creds
			}
		}
	}
	nowMs := time.Now().UnixMilli()
	bst := s.benefitsStoreOf()
	cooldowns := map[string]store.CooldownRow{}
	if bst != nil {
		if cdRows, err := bst.Cooldowns(ctx); err == nil {
			for id, cd := range cdRows {
				if cd.UntilMs > nowMs {
					cooldowns[id] = cd
				}
			}
		}
	}
	for _, r := range rows {
		if wanted[r.ID] {
			states[r.ID] = upstreamStateOfAccounts(ctx, bst, r.ID, accountsByPlatform[r.ID], credsByID, cooldowns, nowMs)
		}
	}
	return states, nil
}

func (s *service) mcpServerToProtoWithState(ctx context.Context, st mcpStore, r store.McpServerRow) (*adminv1.McpServer, error) {
	out := mcpServerToProto(r)
	states, err := s.mcpServerStates(ctx, st, []store.McpServerRow{r})
	if err != nil {
		return nil, err
	}
	out.State = states[r.ID]
	return out, nil
}

func validateMcpLabel(label string) (string, error) {
	label = strings.TrimSpace(label)
	if label == "" {
		return "", adminErr(codeMcpServerLabelInvalid, connect.CodeInvalidArgument, "label is empty")
	}
	return label, nil
}

func validateMcpURL(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", adminErr(codeMcpServerURLInvalid, connect.CodeInvalidArgument, "url is empty")
	}
	u, err := url.Parse(raw)
	if err != nil {
		return "", adminErr(codeMcpServerURLInvalid, connect.CodeInvalidArgument, "url cannot be parsed")
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return "", adminErr(codeMcpServerURLInvalid, connect.CodeInvalidArgument, "url must be http or https")
	}
	if u.Hostname() == "" {
		return "", adminErr(codeMcpServerURLInvalid, connect.CodeInvalidArgument, "url has no host")
	}
	return raw, nil
}

func validateMcpAuthMode(raw string, add bool) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" && add {
		return defaultMcpAuthMode, nil
	}
	if raw != "api_key" && raw != "oauth" {
		return "", adminErr(codeMcpServerAuthModeInvalid, connect.CodeInvalidArgument,
			fmt.Sprintf("auth_mode %q is not api_key or oauth", raw))
	}
	return raw, nil
}

func normalizeMcpLimits(timeout, maxBytes int64, add bool) (int64, int64, error) {
	if timeout < 0 || (timeout == 0 && !add) {
		return 0, 0, adminErr(codeMcpServerTimeoutInvalid, connect.CodeInvalidArgument,
			fmt.Sprintf("timeout_ms %d must be positive", timeout))
	}
	if maxBytes < 0 || (maxBytes == 0 && !add) {
		return 0, 0, adminErr(codeMcpServerMaxBytesInvalid, connect.CodeInvalidArgument,
			fmt.Sprintf("max_response_bytes %d must be positive", maxBytes))
	}
	if timeout == 0 {
		timeout = defaultMcpTimeoutMs
	}
	if maxBytes == 0 {
		maxBytes = defaultMcpMaxResponseBytes
	}
	return timeout, maxBytes, nil
}

func validateMcpID(id string) error {
	if !validMcpServerID(id) {
		return adminErr(codeMcpServerIDInvalid, connect.CodeInvalidArgument,
			fmt.Sprintf("mcp server id %q must match [a-z0-9][a-z0-9_-]{0,30}", id))
	}
	// agentfacade is the built-in self MCP entry served by the gateway
	// itself; a stored row under the same id would shadow /mcp/agentfacade
	// through the per-server proxy, so the id is reserved before any write
	if id == reservedMcpServerID {
		return adminErr(codeMcpServerIDInvalid, connect.CodeInvalidArgument,
			fmt.Sprintf("mcp server id %q is reserved for the built-in AgentFacade MCP server", id))
	}
	return nil
}

// normalizeMcpPluginIDs trims, drops empties and de-duplicates while
// preserving first-seen order so bindings round-trip stably.
func normalizeMcpPluginIDs(ids []string) []string {
	out := make([]string, 0, len(ids))
	seen := make(map[string]bool, len(ids))
	for _, id := range ids {
		id = strings.TrimSpace(id)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		out = append(out, id)
	}
	return out
}

// ListMcpServers returns every registered MCP upstream target.
func (s *service) ListMcpServers(
	ctx context.Context,
	_ *connect.Request[adminv1.ListMcpServersRequest],
) (*connect.Response[adminv1.ListMcpServersResponse], error) {
	st := s.mcpStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: mcp store not wired"))
	}
	rows, err := st.ListMcpServers(ctx)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	states, err := s.mcpServerStates(ctx, st, rows)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	out := &adminv1.ListMcpServersResponse{Servers: make([]*adminv1.McpServer, 0, len(rows))}
	for _, r := range rows {
		server := mcpServerToProto(r)
		server.State = states[r.ID]
		out.Servers = append(out.Servers, server)
	}
	return connect.NewResponse(out), nil
}

// AddMcpServer registers one MCP upstream target. Optional request fields
// use product defaults; duplicate ids are AlreadyExists with a machine code.
func (s *service) AddMcpServer(
	ctx context.Context,
	req *connect.Request[adminv1.AddMcpServerRequest],
) (*connect.Response[adminv1.AddMcpServerResponse], error) {
	st := s.mcpStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: mcp store not wired"))
	}
	id := strings.TrimSpace(req.Msg.GetId())
	if err := validateMcpID(id); err != nil {
		return nil, err
	}
	if _, found, err := st.GetPlatformFull(ctx, id); err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	} else if found {
		return nil, adminErr(codeMcpServerAlreadyExists, connect.CodeAlreadyExists,
			fmt.Sprintf("mcp server %s already exists", id))
	}
	if _, found, err := st.GetProvider(ctx, id); err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	} else if found {
		return nil, adminErr(codeMcpServerIDInvalid, connect.CodeInvalidArgument,
			fmt.Sprintf("mcp server id %s is an account id", id))
	}
	label, err := validateMcpLabel(req.Msg.GetLabel())
	if err != nil {
		return nil, err
	}
	endpoint, err := validateMcpURL(req.Msg.GetUrl())
	if err != nil {
		return nil, err
	}
	authMode, err := validateMcpAuthMode(req.Msg.GetAuthMode(), true)
	if err != nil {
		return nil, err
	}
	timeout, maxBytes, err := normalizeMcpLimits(req.Msg.GetTimeoutMs(), req.Msg.GetMaxResponseBytes(), true)
	if err != nil {
		return nil, err
	}
	enabled := true
	if req.Msg.Enabled != nil {
		enabled = *req.Msg.Enabled
	}
	templates, err := validateHeaderTemplates(req.Msg.GetHeaders())
	if err != nil {
		return nil, err
	}
	if authMode == "api_key" && len(templates) == 0 {
		templates = []headerTemplate{{Name: "Authorization", Value: "Bearer {api-key}"}}
	}
	pluginIDs := normalizeMcpPluginIDs(req.Msg.GetPluginIds())
	oauthProfile, err := validateOAuthClientProfileField(req.Msg.GetOauthClientProfile())
	if err != nil {
		return nil, err
	}
	now := time.Now().UTC()
	row := store.McpServerRow{
		ID: id, Label: label, URL: endpoint, AuthMode: authMode,
		TimeoutMs: timeout, MaxResponseBytes: maxBytes, Enabled: enabled,
		Headers: serializeHeaders(templates), PluginIDs: pluginIDs,
		OAuthClientProfile: oauthProfile, CreatedAt: now, UpdatedAt: now,
	}
	if err := st.InsertMcpServer(ctx, row); err != nil {
		lower := strings.ToLower(err.Error())
		if strings.Contains(lower, "unique") {
			return nil, adminErr(codeMcpServerAlreadyExists, connect.CodeAlreadyExists,
				fmt.Sprintf("mcp server %s already exists", id))
		}
		return nil, adminErr(codeMcpServerWriteFailed, connect.CodeInternal,
			fmt.Sprintf("insert mcp server %s failed: %v", id, err))
	}
	saved, found, err := st.GetMcpServer(ctx, id)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	if !found {
		return nil, adminErr(codeMcpServerNotFound, connect.CodeNotFound,
			fmt.Sprintf("no mcp server %s", id))
	}
	server, err := s.mcpServerToProtoWithState(ctx, st, saved)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	return connect.NewResponse(&adminv1.AddMcpServerResponse{Server: server}), nil
}

// UpdateMcpServer replaces the editable fields of one MCP target located by
// primary_id and can also change its route_address. The deprecated id and
// new_id request fields are ignored for wire compatibility.
func (s *service) UpdateMcpServer(
	ctx context.Context,
	req *connect.Request[adminv1.UpdateMcpServerRequest],
) (*connect.Response[adminv1.UpdateMcpServerResponse], error) {
	st := s.mcpStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: mcp store not wired"))
	}
	primaryID := req.Msg.GetPrimaryId()
	if primaryID <= 0 {
		return nil, adminErr(codeMcpServerNotFound, connect.CodeNotFound, "mcp server primary_id is required")
	}
	existing, found, err := st.GetMcpServerByID(ctx, primaryID)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	if !found {
		return nil, adminErr(codeMcpServerNotFound, connect.CodeNotFound,
			fmt.Sprintf("no mcp server %d", primaryID))
	}
	oldID := existing.ID
	targetID := oldID
	renaming := false
	if req.Msg.RouteAddress != nil {
		next := strings.TrimSpace(req.Msg.GetRouteAddress())
		if next != oldID {
			if next == "" {
				return nil, adminErr(codeMcpServerIDInvalid, connect.CodeInvalidArgument, "mcp server route_address is empty")
			}
			if err := validateMcpID(next); err != nil {
				return nil, err
			}
			if _, taken, err := st.GetMcpServer(ctx, next); err != nil {
				return nil, connect.NewError(connect.CodeInternal, err)
			} else if taken {
				return nil, adminErr(codeMcpServerAlreadyExists, connect.CodeAlreadyExists,
					fmt.Sprintf("mcp server %s already exists", next))
			}
			if _, taken, err := st.GetPlatformFull(ctx, next); err != nil {
				return nil, connect.NewError(connect.CodeInternal, err)
			} else if taken {
				return nil, adminErr(codeMcpServerAlreadyExists, connect.CodeAlreadyExists,
					fmt.Sprintf("mcp server %s already exists", next))
			}
			if _, taken, err := st.GetProvider(ctx, next); err != nil {
				return nil, connect.NewError(connect.CodeInternal, err)
			} else if taken {
				return nil, adminErr(codeMcpServerIDInvalid, connect.CodeInvalidArgument,
					fmt.Sprintf("mcp server id %s is an account id", next))
			}
			targetID = next
			renaming = true
		}
	}
	label, err := validateMcpLabel(req.Msg.GetLabel())
	if err != nil {
		return nil, err
	}
	endpoint, err := validateMcpURL(req.Msg.GetUrl())
	if err != nil {
		return nil, err
	}
	authMode, err := validateMcpAuthMode(req.Msg.GetAuthMode(), false)
	if err != nil {
		return nil, err
	}
	timeoutReq := req.Msg.GetTimeoutMs()
	if timeoutReq == 0 {
		timeoutReq = existing.TimeoutMs
	}
	maxBytesReq := req.Msg.GetMaxResponseBytes()
	if maxBytesReq == 0 {
		maxBytesReq = existing.MaxResponseBytes
	}
	timeout, maxBytes, err := normalizeMcpLimits(timeoutReq, maxBytesReq, false)
	if err != nil {
		return nil, err
	}
	row := existing
	row.ID = targetID
	row.Label = label
	row.URL = endpoint
	row.AuthMode = authMode
	if req.Msg.OauthClientProfile != nil {
		oauthProfile, err := validateOAuthClientProfileField(*req.Msg.OauthClientProfile)
		if err != nil {
			return nil, err
		}
		row.OAuthClientProfile = oauthProfile
	}
	row.TimeoutMs = timeout
	row.MaxResponseBytes = maxBytes
	if req.Msg.Enabled != nil {
		row.Enabled = *req.Msg.Enabled
	}
	row.UpdatedAt = time.Now().UTC()
	if mcpAuthModeSwitched(existing.AuthMode, authMode) {
		// Clear before the write: if the old credentials cannot be removed the
		// switch is refused, so the persisted mode never disagrees with what
		// the accounts still hold. The old route still owns the credentials.
		if err := s.clearMcpAuthModeArtifacts(ctx, st, oldID, authMode); err != nil {
			return nil, adminErr(codeMcpServerWriteFailed, connect.CodeInternal,
				fmt.Sprintf("clear mcp credentials for %s failed: %v", oldID, err))
		}
	}
	var writeErr error
	if renaming {
		writeErr = st.RenameMcpServer(ctx, primaryID, row)
	} else {
		writeErr = st.UpdateMcpServer(ctx, row)
	}
	if writeErr != nil {
		if errors.Is(writeErr, sql.ErrNoRows) {
			return nil, adminErr(codeMcpServerNotFound, connect.CodeNotFound,
				fmt.Sprintf("no mcp server %d", primaryID))
		}
		if strings.Contains(strings.ToLower(writeErr.Error()), "unique") {
			return nil, adminErr(codeMcpServerAlreadyExists, connect.CodeAlreadyExists,
				fmt.Sprintf("mcp server %s already exists", targetID))
		}
		return nil, adminErr(codeMcpServerWriteFailed, connect.CodeInternal,
			fmt.Sprintf("update mcp server %s failed: %v", oldID, writeErr))
	}
	saved, found, err := st.GetMcpServerByID(ctx, primaryID)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	if !found {
		return nil, adminErr(codeMcpServerNotFound, connect.CodeNotFound,
			fmt.Sprintf("no mcp server %d", primaryID))
	}
	server, err := s.mcpServerToProtoWithState(ctx, st, saved)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	return connect.NewResponse(&adminv1.UpdateMcpServerResponse{Server: server}), nil
}

// DeleteMcpServer thoroughly removes an MCP target: memory snapshots and
// login caches through the shared account cleanup, then every persistent
// trace except usage_event through the store transaction.
func (s *service) DeleteMcpServer(
	ctx context.Context,
	req *connect.Request[adminv1.DeleteMcpServerRequest],
) (*connect.Response[adminv1.DeleteMcpServerResponse], error) {
	st := s.mcpStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: mcp store not wired"))
	}
	id := strings.TrimSpace(req.Msg.GetId())
	if err := validateMcpID(id); err != nil {
		return nil, err
	}
	_, found, err := st.GetMcpServer(ctx, id)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	if !found {
		return nil, adminErr(codeMcpServerNotFound, connect.CodeNotFound,
			fmt.Sprintf("no mcp server %s", id))
	}
	providers, err := st.ListProviders(ctx)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	if acc, ok := st.(accountStore); ok {
		for _, p := range providers {
			if p.Platform != id {
				continue
			}
			if _, err := s.forgetAccountRecords(ctx, acc, p.ID); err != nil {
				return nil, connect.NewError(connect.CodeInternal, err)
			}
		}
	}
	deleted, err := st.DeleteMcpServer(ctx, id)
	if err != nil {
		return nil, adminErr(codeMcpServerWriteFailed, connect.CodeInternal,
			fmt.Sprintf("delete mcp server %s failed: %v", id, err))
	}
	if !deleted {
		return nil, adminErr(codeMcpServerNotFound, connect.CodeNotFound,
			fmt.Sprintf("no mcp server %s", id))
	}
	return connect.NewResponse(&adminv1.DeleteMcpServerResponse{}), nil
}
