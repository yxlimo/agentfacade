package admin

// plugin_actions.go — the generic plugin-action face of AdminService:
//
//	InvokePluginAction(plugin_id, account_id, action, input_json)
//
// The panel calls a plugin-declared action (manifest.actions, exported
// `actions` object) inside one account's credential context. The host owns
// every check around the call — plugin exists and is active, carries the
// ACTIONS capability, declares the action, and the account's platform
// actually uses this plugin — so a plugin can never be invoked for an
// account it does not serve, and the panel never needs per-plugin RPCs.
//
// Errors are Connect errors (the response carries only output_json).
// Plugin errors pass through credential scrubbing before they cross, and
// logs record plugin/action/account plus a scrubbed error summary — never
// input or output payloads, which may carry captcha params or tokens.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
)

// InvokePluginAction dispatches one declared plugin action for one account.
func (s *service) InvokePluginAction(
	ctx context.Context,
	req *connect.Request[adminv1.InvokePluginActionRequest],
) (*connect.Response[adminv1.InvokePluginActionResponse], error) {
	pluginID := strings.TrimSpace(req.Msg.GetPluginId())
	accountID := strings.TrimSpace(req.Msg.GetAccountId())
	action := strings.TrimSpace(req.Msg.GetAction())
	inputRaw := req.Msg.GetInputJson()

	invalid := func(format string, args ...any) error {
		return connect.NewError(connect.CodeInvalidArgument, fmt.Errorf(format, args...))
	}
	if pluginID == "" {
		return nil, invalid("plugin_id is required")
	}
	if action == "" {
		return nil, invalid("action is required")
	}
	var input any = map[string]any{}
	if strings.TrimSpace(inputRaw) != "" {
		if err := json.Unmarshal([]byte(inputRaw), &input); err != nil {
			return nil, invalid("input_json is not valid JSON: %v", err)
		}
	}
	if _, ok := input.(map[string]any); !ok {
		return nil, invalid("input_json must be a JSON object")
	}

	// Plugin face: exists, active, ACTIONS capability, declared action.
	if s.deps.Plugins == nil {
		return nil, connect.NewError(connect.CodeFailedPrecondition, errors.New("admin: plugin host not wired"))
	}
	var entry *pluginrt.Plugin
	for _, p := range s.deps.Plugins.List() {
		if p.Manifest.ID == pluginID {
			cand := p
			entry = &cand
			break
		}
	}
	if entry == nil {
		return nil, connect.NewError(connect.CodeNotFound, fmt.Errorf("plugin not found: %s", pluginID))
	}
	if entry.State == pluginrt.StateFailed {
		return nil, connect.NewError(connect.CodeFailedPrecondition, fmt.Errorf("plugin %s failed to load", pluginID))
	}
	if st, ok := s.deps.Plugins.PluginStateOf(pluginID); ok && st != pluginrt.StateActive {
		return nil, connect.NewError(connect.CodeFailedPrecondition, fmt.Errorf("plugin %s is not active", pluginID))
	}
	hasActions := false
	for _, c := range s.deps.Plugins.CapabilitiesOf(pluginID) {
		if c == pluginrt.CapActions {
			hasActions = true
			break
		}
	}
	if !hasActions {
		return nil, connect.NewError(connect.CodeFailedPrecondition, fmt.Errorf("plugin %s does not declare actions", pluginID))
	}
	declared := false
	for _, a := range entry.Manifest.Actions {
		if a.ID == action {
			declared = true
			break
		}
	}
	if !declared {
		return nil, invalid("plugin %s does not declare action %s", pluginID, action)
	}

	// Account face: exists, and its platform uses this plugin.
	st := s.loginStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: login face not wired"))
	}
	callAccountID := ""
	actionCtx := map[string]any{
		"accountId": "", "id": "", "platform": "", "kind": "", "baseUrl": "",
	}
	if accountID != "" {
		row, found, err := st.GetProvider(ctx, accountID)
		if err != nil {
			return nil, connect.NewError(connect.CodeInternal, errors.New(scrubbedActionError(err)))
		}
		if !found {
			return nil, connect.NewError(connect.CodeNotFound, fmt.Errorf("account not found: %s", accountID))
		}
		if !slices.Contains(row.PluginIDs, pluginID) {
			return nil, connect.NewError(connect.CodeFailedPrecondition,
				fmt.Errorf("account %s does not belong to a platform using plugin %s", accountID, pluginID))
		}
		callAccountID = row.ID
		actionCtx = map[string]any{
			"accountId": row.ID, "id": row.ID,
			"platform": row.Platform, "kind": s.kindWordOfRow(row),
			"baseUrl": strings.TrimSpace(row.BaseURL),
		}
	}

	multi := s.loginMultiCaller()
	if multi == nil {
		return nil, connect.NewError(connect.CodeInternal, errors.New("admin: plugin host does not support multi-arg calls"))
	}
	raw, callErr := multi.CallMulti(ctx, pluginID, callAccountID, "actions."+action, pluginrt.HostArg{}, actionCtx, input)
	if callErr != nil {
		summary := scrubbedActionError(callErr)
		slog.Warn("plugin action failed", "plugin", pluginID, "action", action, "account", accountID, "error", summary)
		return nil, connect.NewError(connect.CodeInternal, errors.New(summary))
	}
	if !json.Valid(raw) {
		slog.Warn("plugin action returned invalid JSON", "plugin", pluginID, "action", action, "account", accountID)
		return nil, connect.NewError(connect.CodeInternal, errors.New("plugin action returned invalid JSON"))
	}
	slog.Info("plugin action invoked", "plugin", pluginID, "action", action, "account", accountID)
	return connect.NewResponse(&adminv1.InvokePluginActionResponse{OutputJson: string(raw)}), nil
}

// scrubbedActionError folds a plugin-call error into a panel-safe sentence:
// the plugin's own rejection reason (host wrapper stripped), credential
// shapes scrubbed, truncated so a verbose upstream error cannot flood logs
// or responses.
func scrubbedActionError(err error) string {
	msg := scrubCredentialText(loginErrorTextOf(err), nil)
	msg = strings.Join(strings.Fields(msg), " ")
	if len(msg) > 300 {
		msg = msg[:300]
	}
	return msg
}
