package admin

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"strings"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/store"
)

// AgentHeaderView is the agent-chat projection of one MCP header template.
// Sensitive header values are masked unless they only carry the {api-key}
// reference placeholder: the chat model must never see literal credentials.
type AgentHeaderView struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

// AgentMCPServerView is the model-visible view of one MCP server.
type AgentMCPServerView struct {
	ID                 string            `json:"id"`
	PrimaryID          int64             `json:"primaryId"`
	Label              string            `json:"label"`
	URL                string            `json:"url"`
	Endpoint           string            `json:"endpoint,omitempty"`
	State              string            `json:"state,omitempty"`
	AuthMode           string            `json:"authMode,omitempty"`
	OAuthClientProfile string            `json:"oauthClientProfile,omitempty"`
	TimeoutMs          int64             `json:"timeoutMs,omitempty"`
	MaxResponseBytes   int64             `json:"maxResponseBytes,omitempty"`
	Enabled            bool              `json:"enabled"`
	Builtin            bool              `json:"builtin,omitempty"`
	Headers            []AgentHeaderView `json:"headers,omitempty"`
	HeaderNames        []string          `json:"headerNames,omitempty"`
	PluginIDs          []string          `json:"pluginIds,omitempty"`
	CreatedAt          int64             `json:"createdAt,omitempty"`
	UpdatedAt          int64             `json:"updatedAt,omitempty"`
}

// AgentPlatformView is the model-visible platform row with its model catalogue
// and state, sourced from ListUpstreams.
type AgentPlatformView struct {
	PrimaryID  int64    `json:"primaryId"`
	ID         string   `json:"id"`
	Label      string   `json:"label,omitempty"`
	Kind       string   `json:"kind,omitempty"`
	Enabled    bool     `json:"enabled"`
	State      string   `json:"state,omitempty"`
	Models     []string `json:"models,omitempty"`
	ModelCount int      `json:"modelCount"`
}

// AgentUpstreamErrorGroupView is one grouped upstream error statistics row.
type AgentUpstreamErrorGroupView struct {
	UpstreamID     string `json:"upstreamId"`
	Model          string `json:"model"`
	UpstreamStatus int32  `json:"upstreamStatus"`
	Message        string `json:"message"`
	Count          int64  `json:"count"`
	FirstTs        int64  `json:"firstTs"`
	LastTs         int64  `json:"lastTs"`
}

// AgentUpstreamErrorListView is the bounded answer of list_upstream_errors.
type AgentUpstreamErrorListView struct {
	Groups   []AgentUpstreamErrorGroupView `json:"groups"`
	Total    int64                         `json:"total"`
	ByStatus map[int32]int64               `json:"byStatus,omitempty"`
}

func upstreamStateName(state adminv1.UpstreamState) string {
	name := state.String()
	return strings.TrimPrefix(name, "UPSTREAM_STATE_")
}

// AgentMCPServerSpec is the agent-chat write input for MCP servers.
type AgentMCPServerSpec struct {
	ID       string
	NewID    string
	Label    string
	URL      string
	AuthMode string
	// OAuthClientProfile nil means omitted (keep stored value on update); a non-nil empty string resets it to the default profile
	OAuthClientProfile *string
	TimeoutMs          int64
	MaxResponseBytes   int64
	Enabled            *bool
	Headers            []AgentHeaderView
	PluginIDs          []string
}

func sensitiveHeaderName(name string) bool {
	lower := strings.ToLower(strings.TrimSpace(name))
	switch lower {
	case "authorization", "proxy-authorization", "x-api-key", "api-key", "cookie", "set-cookie":
		return true
	}
	for _, word := range []string{"token", "secret", "key", "password", "credential"} {
		if strings.Contains(lower, word) {
			return true
		}
	}
	return false
}

// sensitiveHeaderTemplates is the closed set of values a sensitive header may
// carry. A placeholder check alone would accept "Bearer {api-key} sk-literal"
// and then the masked list view would hand the literal key to the model
var sensitiveHeaderTemplates = map[string]bool{
	"":                    true,
	"{api-key}":           true,
	"bearer {api-key}":    true,
	"basic {api-key}":     true,
	"token {api-key}":     true,
	"apikey {api-key}":    true,
	"x-api-key {api-key}": true,
}

// sensitiveHeaderTemplateOK reports whether a sensitive header value is one of
// the accepted reference templates; whitespace and case are normalised first
func sensitiveHeaderTemplateOK(value string) bool {
	normalized := strings.Join(strings.Fields(strings.ToLower(strings.TrimSpace(value))), " ")
	return sensitiveHeaderTemplates[normalized]
}

func maskHeaderValue(name, value string) string {
	if sensitiveHeaderName(name) && !sensitiveHeaderTemplateOK(value) {
		return "[redacted]"
	}
	return value
}

func validateAgentHeaders(headers []AgentHeaderView) error {
	for _, h := range headers {
		if sensitiveHeaderName(h.Name) && !sensitiveHeaderTemplateOK(h.Value) {
			return adminErr(codePlatformHeadersValueInvalid, connect.CodeInvalidArgument,
				"header "+h.Name+" must be one of the reference templates such as {api-key} or Bearer {api-key}; literal credentials are not accepted")
		}
	}
	return nil
}

func agentViewFromProto(srv *adminv1.McpServer) AgentMCPServerView {
	view := AgentMCPServerView{
		ID:                 srv.GetId(),
		PrimaryID:          srv.GetPrimaryId(),
		Label:              srv.GetLabel(),
		URL:                srv.GetUrl(),
		Endpoint:           srv.GetEndpoint(),
		State:              upstreamStateName(srv.GetState()),
		AuthMode:           srv.GetAuthMode(),
		OAuthClientProfile: srv.GetOauthClientProfile(),
		TimeoutMs:          srv.GetTimeoutMs(),
		MaxResponseBytes:   srv.GetMaxResponseBytes(),
		Enabled:            srv.GetEnabled(),
		Builtin:            srv.GetBuiltin(),
		PluginIDs:          append([]string(nil), srv.GetPluginIds()...),
		CreatedAt:          srv.GetCreatedAt(),
		UpdatedAt:          srv.GetUpdatedAt(),
	}
	for _, h := range srv.GetHeaders() {
		if h == nil || h.GetName() == "" {
			continue
		}
		view.HeaderNames = append(view.HeaderNames, h.GetName())
		view.Headers = append(view.Headers, AgentHeaderView{
			Name:  h.GetName(),
			Value: maskHeaderValue(h.GetName(), h.GetValue()),
		})
	}
	return view
}

// AgentListMcpServers exposes the MCP management list to agent chat with
// sensitive header values masked.
func (s *service) AgentListMcpServers(ctx context.Context) ([]AgentMCPServerView, error) {
	resp, err := s.ListMcpServers(ctx, connect.NewRequest(&adminv1.ListMcpServersRequest{}))
	if err != nil {
		return nil, err
	}
	out := make([]AgentMCPServerView, 0, len(resp.Msg.GetServers()))
	for _, srv := range resp.Msg.GetServers() {
		out = append(out, agentViewFromProto(srv))
	}
	return out, nil
}

func protoHeadersOf(headers []AgentHeaderView) []*adminv1.HeaderTemplate {
	out := make([]*adminv1.HeaderTemplate, 0, len(headers))
	for _, h := range headers {
		out = append(out, &adminv1.HeaderTemplate{Name: h.Name, Value: h.Value})
	}
	return out
}

// oauthClientProfileValue dereferences the optional spec field; nil on add stores the default profile
func oauthClientProfileValue(p *string) string {
	if p == nil {
		return store.DefaultOAuthClientProfile
	}
	return strings.TrimSpace(*p)
}

// AgentAddMcpServer reuses AddMcpServer validation and rejects literal
// credential header values instead of persisting them from chat.
func (s *service) AgentAddMcpServer(ctx context.Context, spec AgentMCPServerSpec) (AgentMCPServerView, error) {
	if err := validateAgentHeaders(spec.Headers); err != nil {
		return AgentMCPServerView{}, err
	}
	resp, err := s.AddMcpServer(ctx, connect.NewRequest(&adminv1.AddMcpServerRequest{
		Id:                 spec.ID,
		Label:              spec.Label,
		Url:                spec.URL,
		AuthMode:           spec.AuthMode,
		OauthClientProfile: oauthClientProfileValue(spec.OAuthClientProfile),
		TimeoutMs:          spec.TimeoutMs,
		MaxResponseBytes:   spec.MaxResponseBytes,
		Enabled:            spec.Enabled,
		Headers:            protoHeadersOf(spec.Headers),
		PluginIds:          spec.PluginIDs,
	}))
	if err != nil {
		return AgentMCPServerView{}, err
	}
	return agentViewFromProto(resp.Msg.GetServer()), nil
}

// AgentUpdateMcpServer fills omitted fields from the stored row and forwards
// to UpdateMcpServer so validation, auth-mode cleanup and rename rules stay
// in one place.
func (s *service) AgentUpdateMcpServer(ctx context.Context, id string, spec AgentMCPServerSpec) (AgentMCPServerView, error) {
	st := s.mcpStoreOf()
	if st == nil {
		return AgentMCPServerView{}, connect.NewError(connect.CodeUnimplemented, errors.New("admin: mcp store not wired"))
	}
	if len(spec.Headers) > 0 || len(spec.PluginIDs) > 0 {
		return AgentMCPServerView{}, adminErr(codePlatformHeadersValueInvalid, connect.CodeInvalidArgument,
			"mcp_update_server cannot change headers or pluginIds")
	}
	existing, found, err := st.GetMcpServer(ctx, strings.TrimSpace(id))
	if err != nil {
		return AgentMCPServerView{}, connect.NewError(connect.CodeInternal, err)
	}
	if !found {
		return AgentMCPServerView{}, adminErr(codeMcpServerNotFound, connect.CodeNotFound, "no mcp server "+id)
	}
	label := strings.TrimSpace(spec.Label)
	if label == "" {
		label = existing.Label
	}
	endpoint := strings.TrimSpace(spec.URL)
	if endpoint == "" {
		endpoint = existing.URL
	}
	authMode := strings.TrimSpace(spec.AuthMode)
	if authMode == "" {
		authMode = existing.AuthMode
	}
	timeoutReq := spec.TimeoutMs
	if timeoutReq == 0 {
		timeoutReq = existing.TimeoutMs
	}
	maxBytesReq := spec.MaxResponseBytes
	if maxBytesReq == 0 {
		maxBytesReq = existing.MaxResponseBytes
	}
	req := &adminv1.UpdateMcpServerRequest{
		Id:               id,
		PrimaryId:        existing.PrimaryID,
		Label:            label,
		Url:              endpoint,
		AuthMode:         authMode,
		TimeoutMs:        timeoutReq,
		MaxResponseBytes: maxBytesReq,
		Enabled:          spec.Enabled,
	}
	if spec.OAuthClientProfile != nil {
		profileValue := strings.TrimSpace(*spec.OAuthClientProfile)
		req.OauthClientProfile = &profileValue
	}
	if next := strings.TrimSpace(spec.NewID); next != "" && next != id {
		req.RouteAddress = &next
	}
	resp, err := s.UpdateMcpServer(ctx, connect.NewRequest(req))
	if err != nil {
		return AgentMCPServerView{}, err
	}
	return agentViewFromProto(resp.Msg.GetServer()), nil
}

// AgentDeleteMcpServer reuses the thorough account/credential cleanup path.
func (s *service) AgentDeleteMcpServer(ctx context.Context, id string) error {
	_, err := s.DeleteMcpServer(ctx, connect.NewRequest(&adminv1.DeleteMcpServerRequest{Id: id}))
	return err
}

type agentModelResolver interface {
	Resolve(ctx context.Context, published string) (pipeline.Resolved, error)
}

// AgentModelInfo reports whether the published model exists and whether it
// supports tool calls. Unknown models are reported as exists=false so the chat
// handler answers 404 before opening SSE.
func (s *service) AgentModelInfo(ctx context.Context, model string) (bool, bool, error) {
	if r, ok := s.deps.Catalog.(agentModelResolver); ok {
		if _, err := r.Resolve(ctx, model); err != nil {
			if errors.Is(err, pipeline.ErrUnknownModel) {
				return false, false, nil
			}
			var me *pipeline.ModelError
			if errors.As(err, &me) {
				return false, false, nil
			}
			return false, false, err
		}
	}
	for _, entry := range s.ListAggregateCatalog(ctx) {
		if entry.ID == model {
			return true, entry.ToolCall, nil
		}
	}
	for _, m := range s.ListSeededModels(ctx) {
		if m.ID == model {
			if m.HasTraits {
				if v, ok := m.Traits["toolCall"].(bool); ok {
					return true, v, nil
				}
			}
			return true, true, nil
		}
	}
	return false, false, nil
}

// AgentModelContextWindow reports the published model's context window in
// tokens (0 = no window trait). The chat compactor sizes its recent-tail budget
// from this, so a small-window model still leaves room for its own reply.
func (s *service) AgentModelContextWindow(ctx context.Context, model string) (int, error) {
	for _, entry := range s.ListAggregateCatalog(ctx) {
		if entry.ID == model {
			if entry.ContextWindow > 0 {
				return int(entry.ContextWindow), nil
			}
			break
		}
	}
	for _, m := range s.ListSeededModels(ctx) {
		if m.ID != model {
			continue
		}
		if m.HasTraits {
			if v, ok := traitNumber(m.Traits, "contextWindow"); ok {
				return int(v), nil
			}
		}
		break
	}
	return 0, nil
}

// traitNumber reads a numeric trait that may have been stored as a JSON number
// (float64) or as a string by an earlier writer
func traitNumber(traits modelTraits, key string) (int64, bool) {
	v, ok := traits[key]
	if !ok {
		return 0, false
	}
	switch n := v.(type) {
	case float64:
		if n <= 0 {
			return 0, false
		}
		return int64(n), true
	case int64:
		if n <= 0 {
			return 0, false
		}
		return n, true
	case int:
		if n <= 0 {
			return 0, false
		}
		return int64(n), true
	case json.Number:
		if parsed, err := n.Int64(); err == nil && parsed > 0 {
			return parsed, true
		}
		return 0, false
	case string:
		if parsed, err := strconv.ParseInt(strings.TrimSpace(n), 10, 64); err == nil && parsed > 0 {
			return parsed, true
		}
		return 0, false
	}
	return 0, false
}

// AgentScrubCredentialText is the exported scrubber shared with agent chat.
func AgentScrubCredentialText(text string, values []string) string {
	return scrubCredentialText(text, values)
}

// AgentSecretLister is the store face AgentCredentialValues reads.
type AgentSecretLister interface {
	ListSecrets(ctx context.Context, prefix string) ([]store.SecretRow, error)
}

func collectJSONStringValues(raw json.RawMessage, out *[]string) {
	var v any
	if err := json.Unmarshal(raw, &v); err != nil {
		return
	}
	var walk func(any)
	walk = func(node any) {
		switch x := node.(type) {
		case string:
			if len(x) >= 4 {
				*out = append(*out, x)
			}
		case []any:
			for _, item := range x {
				walk(item)
			}
		case map[string]any:
			for _, item := range x {
				walk(item)
			}
		}
	}
	walk(v)
}

// AgentCredentialValues collects every stored secret string plus the gateway
// API keys so chat SSE text, tool results, errors and logs can scrub them.
func AgentCredentialValues(ctx context.Context, st AgentSecretLister, gatewayKeys []string) []string {
	seen := map[string]bool{}
	out := make([]string, 0, len(gatewayKeys)+8)
	add := func(v string) {
		if v == "" || seen[v] {
			return
		}
		seen[v] = true
		out = append(out, v)
	}
	for _, k := range gatewayKeys {
		add(k)
	}
	if st == nil {
		return out
	}
	rows, err := st.ListSecrets(ctx, "")
	if err != nil {
		return out
	}
	for _, row := range rows {
		collectJSONStringValues(json.RawMessage(row.Data), &out)
	}
	// collectJSONStringValues appended directly; dedupe while preserving order.
	deduped := out[:0]
	seen = map[string]bool{}
	for _, v := range out {
		if v == "" || seen[v] {
			continue
		}
		seen[v] = true
		deduped = append(deduped, v)
	}
	return deduped
}
