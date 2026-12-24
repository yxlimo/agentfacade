package admin

// inference.go — TestAccountInference: the panel's "test this account"
// button. Unlike TestCredential (which probes the credential itself, e.g. a
// model list or quota probe), this sends one real, very short non-streaming
// inference request through the platform/account's live forwarding path:
//
//   - simulated-client plugins go through plugin forward (pipeline
//     ForwardViaPlugin), so vendor headers/session handling stay in the
//     plugin and never get hand-rolled here;
//   - open platforms go through pipeline Forward with the platform dialect
//     and base_url (the same request construction/targetURL logic real
//     traffic uses: base URL plus dialect path appended verbatim).
//
// The credential id must resolve to an inference credential of that account
// (Credential.inference); a non-inference slot, a missing credential, an
// empty model or an absent credential row all answer a readable ok=false
// message. Every error string passes scrubCredentialText with all stored
// values of the account before leaving this face.

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/dialect"
	"agentfacade/internal/pipeline"
	"agentfacade/internal/store"
)

const (
	inferenceProbeTimeout   = 30 * time.Second
	inferenceProbeMaxTokens = 64
	defaultInferencePrompt  = "short reply ok"
)

// TestAccountInference runs one short real inference request against the
// account owning the given inference credential.
func (s *service) TestAccountInference(
	ctx context.Context,
	req *connect.Request[adminv1.TestAccountInferenceRequest],
) (*connect.Response[adminv1.TestAccountInferenceResponse], error) {
	in := req.Msg
	out := s.testAccountInference(
		ctx,
		strings.TrimSpace(in.GetCredentialId()),
		strings.TrimSpace(in.GetModel()),
		in.GetPrompt(),
		strings.TrimSpace(in.GetEffort()),
	)
	return connect.NewResponse(out), nil
}

func (s *service) testAccountInference(ctx context.Context, credentialID, model, prompt, effort string) *adminv1.TestAccountInferenceResponse {
	fail := func(msg string) *adminv1.TestAccountInferenceResponse {
		return &adminv1.TestAccountInferenceResponse{
			Ok: false, Message: msg, Model: model, CheckedAt: time.Now().UnixMilli(),
		}
	}
	if strings.TrimSpace(prompt) == "" {
		prompt = defaultInferencePrompt
	}
	st := s.accountStoreOf()
	target, msg, ok := s.credentialTarget(ctx, st, credentialID)
	if !ok {
		return fail(msg)
	}
	creds, err := s.accountCredentials(ctx, st, target.row)
	if err != nil {
		return fail("凭据读不出来：看日志")
	}
	values := scrubValuesOf(ctx, st, creds)

	baseID := credentialID
	if i := strings.IndexByte(baseID, '#'); i >= 0 {
		baseID = baseID[:i]
	}
	var cred *credentialView
	for i := range creds {
		if creds[i].ID == credentialID || creds[i].ID == baseID {
			cred = &creds[i]
			break
		}
	}
	if cred == nil {
		return fail(scrubCredentialText(fmt.Sprintf("没有这条凭据：%s", credentialID), values))
	}
	if !cred.Inference {
		return fail(scrubCredentialText(fmt.Sprintf("这条凭据不是推理凭据：%s", credentialID), values))
	}
	if !cred.Present {
		return fail("这条凭据还没有配置")
	}
	if model == "" {
		return fail("请选择要测试的模型")
	}

	t := s.inferenceTarget(ctx, target.row, cred)
	host, _ := s.deps.Plugins.(pipeline.PluginHost)
	pipe := &pipeline.Pipe{Host: host}

	probeCtx, cancel := context.WithTimeout(ctx, inferenceProbeTimeout)
	defer cancel()
	start := time.Now()
	res, perr := pipe.ProbeInference(probeCtx, t, model, prompt, effort, inferenceProbeMaxTokens)
	durationMs := time.Since(start).Milliseconds()
	if durationMs < 1 {
		durationMs = 1
	}
	if perr != nil {
		detail := perr.Error()
		var ue *pipeline.UpstreamError
		if errors.As(perr, &ue) {
			detail = string(ue.Body)
			if strings.TrimSpace(detail) == "" {
				detail = fmt.Sprintf("HTTP %d", ue.Status)
			}
		} else if strings.TrimSpace(detail) == "" && res.Status > 0 {
			detail = fmt.Sprintf("HTTP %d", res.Status)
		}
		detail = scrubCredentialText(detail, values)
		return &adminv1.TestAccountInferenceResponse{
			Ok: false, Message: detail,
			Model: model, DurationMs: durationMs, CheckedAt: time.Now().UnixMilli(),
		}
	}

	promptTokens := int64(res.Usage.Input)
	completionTokens := int64(res.Usage.Output)
	totalTokens := promptTokens + completionTokens
	var tps float64
	if completionTokens > 0 && durationMs > 0 {
		tps = float64(completionTokens) / (float64(durationMs) / 1000.0)
	}
	return &adminv1.TestAccountInferenceResponse{
		Ok:               true,
		Message:          "推理测试通过",
		Reply:            res.Reply,
		Model:            model,
		DurationMs:       durationMs,
		PromptTokens:     promptTokens,
		CompletionTokens: completionTokens,
		TotalTokens:      totalTokens,
		TokensPerSecond:  tps,
		CheckedAt:        time.Now().UnixMilli(),
	}
}

// inferenceTarget renders the concrete Target for the requested account
// through the same Catalog construction the request path uses (plugin
// selection, dialect, base_url, header templates, session header names). The
// requested credential's value overrides the inference key so the probe
// always uses the exact credential the panel selected.
// dialectOfRow resolves one row's wire dialect through the platform
// protocol resolver, falling back to the legacy kind word's dialect
// when resolution cannot answer (damaged bases).
func dialectOfRow(row store.ProviderRow, kind string) dialect.Dialect {
	if res, err := store.ResolvePlatformProtocol(row.PlatformRow(), ""); err == nil {
		return dialect.Dialect(res.Dialect)
	}
	return dialect.Dialect(store.ProtocolDialect(kind))
}
func (s *service) inferenceTarget(ctx context.Context, row store.ProviderRow, cred *credentialView) pipeline.Target {
	kind := s.kindOfMergedRow(row.Platform, row.Kind)
	var t pipeline.Target
	if cat, ok := s.deps.Catalog.(interface {
		TargetForProvider(context.Context, store.ProviderRow) pipeline.Target
	}); ok {
		t = cat.TargetForProvider(ctx, row)
	} else {
		t = pipeline.Target{
			AccountRef:    row.ID,
			AccountID:     row.ID,
			PlatformID:    row.Platform,
			PlatformKind:  kind,
			PlatformLabel: row.Label,
			BaseURL:       row.BaseURL,
			Dialect:       dialectOfRow(row, kind),
			Weight:        row.Weight,
			Headers:       pipeline.ParseStoredHeaders(row.Headers),
		}
	}
	if t.AccountRef == "" {
		t.AccountRef = row.ID
	}
	if t.AccountID == "" {
		t.AccountID = row.ID
	}
	if t.PlatformID == "" {
		t.PlatformID = row.Platform
	}
	if t.PlatformKind == "" {
		t.PlatformKind = kind
	}
	if t.PlatformLabel == "" {
		t.PlatformLabel = row.Platform
	}
	if t.Dialect == "" {
		t.Dialect = dialectOfRow(row, kind)
	}
	// Plugin forward selection: Catalog.TargetForProvider already sets
	// PluginID from the Hooks forward probe; fill it from the plugin
	// registry when the catalog face was not wired (tests / embedded runs).
	if t.PluginID == "" && s.deps.Plugins != nil {
		if hooks, ok := s.deps.Plugins.(pipeline.PluginHookChecker); ok {
			if pid := resolvePluginID(s.deps.Plugins, row, kind); pid != "" && hooks.HasHook(pid, "forward") {
				t.PluginID = pid
			}
		}
	}
	if cred != nil && cred.Kind == "api_key" && cred.Value != "" {
		t.APIKey = cred.Value
	}
	return t
}

// secretFieldNames are the stored JSON keys whose string values are
// credential material and must be scrubbed out of any error sentence.
var secretFieldNames = map[string]bool{
	"accesstoken":  true,
	"refreshtoken": true,
	"idtoken":      true,
	"token":        true,
	"authtoken":    true,
	"sessiontoken": true,
	"sessionkey":   true,
	"cookie":       true,
	"cookies":      true,
	"apikey":       true,
	"api_key":      true,
	"value":        true,
	"password":     true,
	"passwd":       true,
	"secret":       true,
	"clientsecret": true,
}

// scrubValuesOf collects every credential value stored for the account —
// the slot values plus the secret-field strings inside each slot's JSON row
// (refreshToken, cookie, etc.) — for scrubCredentialText.
func scrubValuesOf(ctx context.Context, st accountStore, creds []credentialView) []string {
	var out []string
	seen := map[string]bool{}
	add := func(v string) {
		v = strings.TrimSpace(v)
		if v == "" || seen[v] {
			return
		}
		seen[v] = true
		out = append(out, v)
	}
	for _, c := range creds {
		add(c.Value)
	}
	for _, c := range creds {
		rec, found, err := st.GetSecret(ctx, c.ID)
		if err != nil || !found {
			continue
		}
		collectSecretValues(decodeJSONObject(rec.Data), add)
	}
	return out
}

func collectSecretValues(v any, add func(string)) {
	switch x := v.(type) {
	case map[string]any:
		for k, val := range x {
			if s, ok := val.(string); ok {
				if secretFieldNames[strings.ToLower(strings.TrimSpace(k))] {
					add(s)
				}
				continue
			}
			collectSecretValues(val, add)
		}
	case []any:
		for _, item := range x {
			collectSecretValues(item, add)
		}
	}
}
