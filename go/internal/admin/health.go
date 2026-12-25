package admin

// health.go — /health 的读面：httpapi 的 /health 经 cmd/server 的 adapter
// 消费这几项。TS 把这些真值放在 runtime/health、runtime/benefits 与各
// kind 的 credential/outOfCredits 钩子里；Go 侧的真值在 admin（额度
// sweeper、签到 lastRun、凭据槽读取），读面因此也落在 admin。

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"agentfacade/internal/store"
)

// CredentialState enum values (proto agentfacade/admin/v1; TS /health
// serializes the CredentialState number).
const (
	credentialEnumAuthenticated = 1
	credentialEnumMissing       = 2
	credentialEnumExpired       = 3
	credentialEnumError         = 4
	credentialEnumUsable        = 5
)

// HealthCredential is TS CredentialView (lib/upstream/provider-kinds.ts):
// what /health's account row shows for one account's credential — masked
// metadata only, never a raw value. Status carries the CredentialState enum
// value (proto agentfacade/admin/v1: 1 authenticated, 2 missing, 3 expired,
// 4 error, 5 usable, 6 anonymous).
type HealthCredential struct {
	Kind         string
	Status       int32
	Fingerprint  string
	ExpiresAtMs  int64
	RemainingSec int64
	Warning      bool
	Detail       string
	Generation   int32
}

// missingHealthCredential is TS missingCredential() (kinds/
// compatible-platform.ts): an account that declares no inference slot.
func missingHealthCredential() HealthCredential {
	return HealthCredential{Kind: "api_key", Status: credentialEnumMissing}
}

// credentialKindOf is the kind word the account belongs to: the row's own
// kind, else the loaded plugin manifest that owns its platform.
func (s *service) credentialKindOf(row store.ProviderRow) string {
	return s.kindOfMergedRow(row.Platform, row.Kind)
}

// credentialWarnMsOf is TS configNumber("MINIMAX_AUTH_WARN_MS", 10*60*1000):
// env > DB config row > 10 minutes.
func (s *service) credentialWarnMsOf(ctx context.Context) int64 {
	const def = 10 * 60 * 1000
	key := "MINIMAX_AUTH_WARN_MS"
	parse := func(raw string) (int64, bool) {
		n, err := strconv.ParseInt(strings.TrimSpace(raw), 10, 64)
		if err != nil || n < 0 {
			return 0, false
		}
		return n, true
	}
	if v, ok := os.LookupEnv(key); ok && strings.TrimSpace(v) != "" {
		if n, ok := parse(v); ok {
			return n
		}
		return def
	}
	if rows, err := stConfigOverrides(ctx, s.benefitsStoreOf()); err == nil {
		if raw, ok := rows[key]; ok {
			if n, ok := parse(raw); ok {
				return n
			}
		}
	}
	return def
}

// stConfigOverrides is a tiny wrapper so both error and map are available
// where ListConfigRows fails (caller falls back to the default).
func stConfigOverrides(ctx context.Context, st any) (map[string]string, error) {
	return configOverridesOfErr(ctx, st)
}

// healthSessionDetailOf reads the error/hint words a stored session carries
// (TS qoderStatus/workbuddyStatus error + hint). No session row is the
// "no session" error all four session kinds report when anonymous.
func healthSessionDetailOf(ctx context.Context, st accountStore, row store.ProviderRow) (detail string, refused bool) {
	rec, found, err := st.GetSecret(ctx, sessionSecretID(row.ID))
	if err != nil || !found {
		return "no session", false
	}
	data := decodeJSONObject(rec.Data)
	errText := firstString(data, "error", "lastError")
	hint := firstString(data, "hint")
	switch {
	case errText != "" && hint != "":
		detail = errText + "：" + hint
	case errText != "":
		detail = errText
	default:
		detail = hint
	}
	if b, ok := data["refused"].(bool); ok && b {
		refused = true
	} else if v, ok := data["refused"].(string); ok && strings.TrimSpace(v) != "" {
		refused = true
		if detail == "" {
			detail = v
		}
	}
	return detail, refused
}

// credentialStateOfRaw is TS credentialStateOf: the upstream's raw status
// word → CredentialState enum. Session kinds answer "authenticated"
// (AUTHENTICATED=1), the panel credential table answers "usable" (USABLE=5);
// anonymous and missing both mean "no credential" (MISSING=2).
func credentialStateOfRaw(status string) int32 {
	switch status {
	case "authenticated":
		return credentialEnumAuthenticated
	case "expired":
		return credentialEnumExpired
	case "error":
		return credentialEnumError
	case "usable":
		return credentialEnumUsable
	case "anonymous", "missing":
		return credentialEnumMissing
	default:
		return credentialEnumMissing
	}
}

// healthCredentialOfSlot maps one slot's stored facts through TS
// fromUpstreamStatus: the raw status word is the kinds' own
// (authenticated / expired / usable / missing / error / anonymous) and is
// then translated into the CredentialState enum. Warning follows each kind's
// own rule — minimax warns inside MINIMAX_AUTH_WARN_MS (default 10 minutes),
// qoder/workbuddy only when expired or refused, zcode never — and detail
// carries the session's error/hint words (with the 凭据即将到期 default when a
// warning has no detail, exactly TS fromUpstreamStatus).
func healthCredentialOfSlot(v credentialView, kind, infer string, nowMs, warnMs int64, detail string, refused bool) HealthCredential {
	session := infer == "session"
	rawStatus := "missing"
	if session {
		switch {
		case !v.Present:
			rawStatus = "anonymous"
		case v.Status == statusExpired:
			rawStatus = "expired"
		case v.Status == statusError:
			rawStatus = "error"
		default:
			rawStatus = "authenticated"
		}
	} else {
		switch v.Status {
		case statusUsable:
			rawStatus = "usable"
		case statusExpired:
			rawStatus = "expired"
		case statusError:
			rawStatus = "error"
		default:
			rawStatus = "missing"
		}
	}
	out := HealthCredential{
		Kind:       v.Kind,
		Status:     credentialStateOfRaw(rawStatus),
		Generation: int32(v.Generation),
	}
	if session && refused {
		// kind.credential refusal overrides: minimax/qoder/workbuddy answer
		// ERROR, zcode answers EXPIRED, all with the relogin detail.
		detail = "令牌被上游拒绝，需重新登录"
		if vendorHealthFamily(kind) == vendorKindZcode {
			out.Status = credentialEnumExpired
		} else {
			out.Status = credentialEnumError
		}
	}
	if v.Present {
		out.Fingerprint = maskOf(v.Value)
	}
	out.ExpiresAtMs = v.ExpiresAt
	if v.ExpiresAt > 0 {
		out.RemainingSec = (v.ExpiresAt - nowMs) / 1000
	}
	if v.LastError != "" {
		detail = v.LastError
	}
	if detail == "" && session && !v.Present {
		detail = "no session"
	}
	out.Detail = detail
	switch vendorHealthFamily(kind) {
	case vendorKindMinimax:
		out.Warning = session && v.ExpiresAt > 0 && v.ExpiresAt-nowMs < warnMs
	case vendorKindQoder, vendorKindWorkbuddy:
		// TS: warning means "nobody can fix this" — the token is gone and the
		// refresh did not replace it. A token merely near expiry is normal.
		out.Warning = session && v.ExpiresAt > 0 && v.ExpiresAt-nowMs <= 0
	case vendorKindZcode:
		out.Warning = false
	default:
		out.Warning = false
	}
	if session && refused {
		out.Warning = vendorHealthFamily(kind) != vendorKindZcode
	}
	if out.Warning && out.Detail == "" {
		out.Detail = "凭据即将到期"
	}
	return out
}

// HealthCredentialOf is TS kind.credential(row) for /health: the inference
// slot's sanitized view — first usable inference slot, else the first
// inference slot (fillAccountCredentialFacts's order), missingHealthCredential()
// when the account declares none. ok=false means the read itself failed
// (TS credentialVerdictOf's "unknown"), never "no credential"; the detail
// carries the read error so /health can keep it.
func (s *service) HealthCredentialOf(ctx context.Context, row store.ProviderRow) (HealthCredential, bool) {
	st := s.accountStoreOf()
	if st == nil {
		return missingHealthCredential(), false
	}
	creds, err := s.accountCredentials(ctx, st, row)
	if err != nil {
		// TS credentialVerdictOf: a failed read is the gateway's own failure,
		// not "no credential" — leave a trace in auth.log.
		s.authLog(fmt.Sprintf("读 %s 的凭据失败", row.ID), err.Error())
		c := missingHealthCredential()
		c.Detail = err.Error()
		return c, false
	}
	var pick *credentialView
	for i := range creds {
		if creds[i].Inference && creds[i].Status == statusUsable {
			pick = &creds[i]
			break
		}
	}
	if pick == nil {
		for i := range creds {
			if creds[i].Inference {
				pick = &creds[i]
				break
			}
		}
	}
	if pick == nil {
		return missingHealthCredential(), true
	}
	infer := s.inferWithForRow(row)
	kind := s.credentialKindOf(row)
	now := time.Now().UnixMilli()
	detail, refused := "", false
	if infer == "session" {
		detail, refused = healthSessionDetailOf(ctx, st, row)
	}
	var warnMs int64
	if vendorHealthFamily(kind) == vendorKindMinimax {
		warnMs = s.credentialWarnMsOf(ctx)
	}
	return healthCredentialOfSlot(*pick, kind, infer, now, warnMs, detail, refused), true
}

// authLog is TS authLog (lib/account/auth-log.ts): append one line to
// auth.log in the data directory and echo the event to stdout.
func (s *service) authLog(event, detail string) {
	s.authLogWith(event, detail, true)
}

// authLogWith is the single authLog helper (TS authLog(dir, event, detail,
// {toStdout})): the line always lands in auth.log on the data volume; when
// toStdout is false only the event is echoed to stdout so identifying detail
// never reaches the container log.
func (s *service) authLogWith(event, detail string, toStdout bool) {
	line := time.Now().UTC().Format("2006-01-02T15:04:05.000Z") + " " + event
	if detail != "" {
		line += " " + detail
	}
	dir := s.dataDir()
	if err := os.MkdirAll(dir, 0o755); err == nil {
		if f, err := os.OpenFile(filepath.Join(dir, "auth.log"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644); err == nil {
			_, _ = f.WriteString(line + "\n")
			_ = f.Close()
		}
	}
	shown := event
	if detail != "" && toStdout {
		shown += " " + detail
	}
	slog.Info("[AUTH] " + shown)
}

// HealthOutOfCredits is TS outOfCredits(accountId) for /health: the design
// §3.3 judgement over the stored quota probe (quotaExhausted — one source;
// no probe is "don't know", which is not exhausted).
func (s *service) HealthOutOfCredits(ctx context.Context, accountID string) bool {
	st := s.benefitsStoreOf()
	if st == nil {
		return false
	}
	return quotaExhausted(quotaProbeOf(ctx, st, accountID))
}

// HealthSnapshotMeta is TS peekHealthSnapshot()/healthRefreshing() for
// /health's snapshot meta: the committed health snapshot's clock (0 = no
// round has written yet) and whether a whole-table refresh is in flight.
//
// at comes from the same in-memory snapshot state the account rows live in
// (health_snapshot.go commits data + at under one lock); lastFull (the full
// round's schedule clock) is only a defensive fallback for an uncommitted
// state, and before any round both are zero. refreshing follows TS
// healthRefreshing() = healthRefresh !== null: only a full round (scope "")
// flips it; a single-platform/account partial refresh does not.
func (s *service) HealthSnapshotMeta(ctx context.Context) (int64, bool) {
	q := s.quotaRefreshOf()
	q.mu.Lock()
	lastFull := q.lastFull
	refreshing := q.fullRefreshing()
	q.mu.Unlock()
	at := s.healthSnapshotAt()
	if at.IsZero() {
		at = lastFull
	}
	var atMs int64
	if !at.IsZero() {
		atMs = at.UnixMilli()
	}
	return atMs, refreshing
}

// HealthPlatformModels counts each platform's models with TS
// availability.ids.length semantics (judgment.ts platformCatalog): the
// platform's kind catalog (simulated kinds via the plugin models hook,
// dialect kinds from the platform row's models JSON, both wrapped by
// platform_model_override like TS applyModelOverrides) plus the upstream
// models declared by enabled aggregate targets (state.ts declaredModels),
// deduped. The platforms/providers/declared tables are the ones /health
// already read for this request; overrides are read through the models store.
// Empty when the platform has no accounts.
func (s *service) HealthPlatformModels(ctx context.Context, platforms []store.PlatformRow, providers []store.ProviderRow, declared map[string][]string) (map[string]int, error) {
	st := s.modelsStoreOf()
	byPlatform := map[string][]store.ProviderRow{}
	for _, row := range providers {
		byPlatform[row.Platform] = append(byPlatform[row.Platform], row)
	}
	out := map[string]int{}
	for _, plat := range platforms {
		accounts := byPlatform[plat.RouteAddress]
		if len(accounts) == 0 {
			continue // TS platformCatalog: no accounts → empty catalog
		}
		models, err := s.effectivePlatformCatalog(ctx, st, plat, accounts)
		if err != nil {
			return nil, err
		}
		seen := map[string]bool{}
		for _, m := range models {
			if m.ID != "" {
				seen[m.ID] = true
			}
		}
		for _, id := range declared[plat.RouteAddress] {
			if strings.TrimSpace(id) != "" {
				seen[id] = true
			}
		}
		out[plat.RouteAddress] = len(seen)
	}
	return out, nil
}

func appendUniqueModel(list []string, v string) []string {
	if slices.Contains(list, v) {
		return list
	}
	return append(list, v)
}

// HealthBenefitsStatus is /health's benefits block (TS benefits.lastRun +
// benefitUpstreams().length > 0 + BENEFITS_INTERVAL_MS). lastRunAt is the TS
// ISO string (empty = never ran → rendered null). BENEFITS_DISABLED and
// BENEFITS_INTERVAL_MS resolve env > DB config > fallback, the same order the
// scheduler (main.go benefitsIntervalOf) uses. running is false because Go's
// round runs synchronously — nothing observable is in flight between ticks.
type HealthBenefitsStatus struct {
	Enabled     bool
	IntervalMs  int64
	LastRunAt   string // TS ISO string; "" = never ran (TS null)
	Running     bool
	LastOutcome []BenefitOutcome // nil = never ran (TS null)
}

// BenefitOutcome aliases the in-memory outcome rows (benefitOutcome) so the
// /health adapter passes them through without a re-marshal.
type BenefitOutcome = benefitOutcome

func (s *service) HealthBenefitsStatus(ctx context.Context) HealthBenefitsStatus {
	out := HealthBenefitsStatus{}
	out.LastOutcome = getBenefitOutcomes()
	var last time.Time
	for _, o := range out.LastOutcome {
		if t, err := time.Parse(time.RFC3339, o.At); err == nil && t.After(last) {
			last = t
		}
	}
	if !last.IsZero() {
		out.LastRunAt = last.UTC().Format("2006-01-02T15:04:05.000Z")
	}
	st := s.benefitsStoreOf()
	overrides := configOverridesOf(ctx, st)
	intervalMs := int64(3600000) // TS configNumber("BENEFITS_INTERVAL_MS", 3600000)
	if raw, _ := resolveSetting(userSettingByKey["BENEFITS_INTERVAL_MS"], overrides); raw != "" {
		if n, err := strconv.ParseInt(strings.TrimSpace(raw), 10, 64); err == nil && n > 0 {
			intervalMs = n
		}
	}
	out.IntervalMs = intervalMs
	if raw, _ := resolveSetting(userSettingByKey["BENEFITS_DISABLED"], overrides); raw != "" {
		if b, ok := parseBoolValue(raw); ok && b {
			return out // TS benefitUpstreams(): disabled → enabled false
		}
	}
	if st == nil {
		return out
	}
	rows, err := st.ListProviders(ctx)
	if err != nil {
		return out
	}
	for _, row := range rows {
		if row.Enabled && s.platformHasBenefits(row) {
			out.Enabled = true
			break
		}
	}
	return out
}

// configRowsReader is the DB-config read face (store.ListConfigRows).
type configRowsReader interface {
	ListConfigRows(ctx context.Context) ([]store.ConfigRow, error)
}

// configOverridesOf builds the resolveSetting database override map from the
// store's config rows (env still wins inside resolveSetting). Missing/unwired
// store → empty map (fallback).
func configOverridesOf(ctx context.Context, st any) map[string]string {
	out, _ := configOverridesOfErr(ctx, st)
	return out
}

// configOverridesOfErr is configOverridesOf keeping the read error for callers
// that need to distinguish "no rows" from "could not read" (MINIMAX_AUTH_WARN_MS).
func configOverridesOfErr(ctx context.Context, st any) (map[string]string, error) {
	out := map[string]string{}
	r, ok := st.(configRowsReader)
	if !ok {
		return out, nil
	}
	rows, err := r.ListConfigRows(ctx)
	if err != nil {
		return out, err
	}
	for _, row := range rows {
		out[row.Key] = row.Value
	}
	return out, nil
}
