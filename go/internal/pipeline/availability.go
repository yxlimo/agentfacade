package pipeline

// availability.go — shared platform/account availability judgement (TS
// lib/platform/platform-state/judgment.ts + credentials + quotaExhausted).
// pipeline and admin both call CredentialVerdictOf so routing reachability,
// /health and /v1/models read the same credential verdict instead of drifting.

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"agentfacade/internal/store"
)

const (
	verdictOK      = "ok"
	verdictMissing = "missing"
	verdictExpired = "expired"
	verdictUnknown = "unknown"
)

// NowMs is the wall clock used by availability judgement (exported so admin's
// reachability face uses the same clock without its own time plumbing).
func NowMs() int64 { return time.Now().UnixMilli() }

// CredentialVerdictOf judges one account's inference credential the TS
// credentialVerdictOf way: ok (usable), missing (no inference credential),
// expired (stored session past expiresAtMs), unknown (the read itself failed —
// a gateway fault, not an operator error). inferWith is the credential form
// resolved from scanned manifests (session or api_key), never a kind word.
// A nil reader counts as unknown.
func CredentialVerdictOf(ctx context.Context, reader AccountKeyReader, inferWith, accountID string, now int64) string {
	if reader == nil {
		return verdictUnknown
	}
	session := strings.EqualFold(strings.TrimSpace(inferWith), InferWithSession)
	secretID := "key:provider:" + accountID + ":key"
	if session {
		secretID = "session:provider:" + accountID
	}
	rec, found, err := reader.GetSecret(ctx, secretID)
	if err != nil {
		return verdictUnknown
	}
	if !found {
		return verdictMissing
	}
	var m map[string]any
	if err := json.Unmarshal([]byte(strings.TrimSpace(rec.Data)), &m); err != nil || m == nil {
		return verdictMissing
	}
	if session {
		token := strings.TrimSpace(firstString(m, "accessToken", "cookie", "token"))
		if token == "" {
			return verdictMissing
		}
		exp := int64FieldOf(m, "expiresAtMs")
		if exp > 0 && exp <= now {
			return verdictExpired
		}
		return verdictOK
	}
	key := strings.TrimSpace(firstString(m, "apiKey", "value"))
	if key == "" {
		return verdictMissing
	}
	return verdictOK
}

func int64FieldOf(m map[string]any, key string) int64 {
	switch v := m[key].(type) {
	case float64:
		return int64(v)
	case int64:
		return v
	case int:
		return int64(v)
	}
	return 0
}

// quotaProbe mirrors the stored quota cache row shape (TS QuotaProbe; same
// JSON fields admin's quotaProbeRow decodes).
type quotaProbe struct {
	State       string `json:"state"`
	RecoverAtMs int64  `json:"recoverAtMs"`
	Balance     *struct {
		Available float64 `json:"available"`
	} `json:"balance"`
	TokenPlan *struct {
		Windows []struct {
			RemainingPercent int32 `json:"remainingPercent"`
			ResetsAt         int64 `json:"resetsAt"`
		} `json:"windows"`
	} `json:"tokenPlan"`
}

func readQuotaProbeOf(ctx context.Context, reader CacheReader, accountID string) *quotaProbe {
	if reader == nil {
		return nil
	}
	qctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	row, found, err := reader.GetCache(qctx, "quota:"+accountID)
	if err != nil || !found {
		return nil
	}
	var p quotaProbe
	if err := json.Unmarshal([]byte(row.Data), &p); err != nil {
		return nil
	}
	return &p
}

// quotaExhaustedProbe is the shared out-of-credits judgement over a quota
// probe (same rules as admin/benefits.go quotaExhausted: blocked/no_quota,
// zero remaining balance, or any empty token-plan window are exhausted;
// unknown is not).
func quotaExhaustedProbe(p *quotaProbe) bool {
	if p == nil {
		return false
	}
	switch p.State {
	case "no_quota", "blocked":
		return true
	}
	if p.TokenPlan != nil {
		balancePositive := p.Balance != nil && p.Balance.Available > 0
		anyWindowEmpty := false
		for _, w := range p.TokenPlan.Windows {
			if w.RemainingPercent <= 0 {
				anyWindowEmpty = true
				break
			}
		}
		if !balancePositive && anyWindowEmpty {
			return true
		}
	}
	if p.Balance != nil && p.Balance.Available <= 0 {
		return true
	}
	return false
}

// quotaRecoveryAtMs mirrors admin accountRecoveryAtMs: plugin recoverAt, then
// exhausted token-plan window resetsAt, then the cooldown table; 0 means
// unknown (never fabricate a duration).
func quotaRecoveryAtMs(p *quotaProbe, coolingUntil, now int64) int64 {
	if p != nil && p.RecoverAtMs > 0 && p.RecoverAtMs > now {
		return p.RecoverAtMs
	}
	var windowEnd int64
	if p != nil && p.TokenPlan != nil {
		for _, w := range p.TokenPlan.Windows {
			if w.RemainingPercent <= 0 && w.ResetsAt > now && w.ResetsAt > windowEnd {
				windowEnd = w.ResetsAt
			}
		}
	}
	if windowEnd > 0 {
		return windowEnd
	}
	if coolingUntil > now {
		return coolingUntil
	}
	return 0
}

type accountJudgement struct {
	row          store.ProviderRow
	verdict      string
	probe        *quotaProbe
	coolingUntil int64
	spent        bool
	spentUntil   int64 // 0 = spent, recovery time unknown
}

type platformAvailability struct {
	state   string
	untilMs int64
	enabled []accountJudgement // weight order (heaviest first)
	serving []accountJudgement // verdict ok|unknown
	usable  []accountJudgement // ok, not spent, not cooling
	cooling map[string]int64
	spent   map[string]int64 // only spent accounts; 0 = unknown recovery
}

// platformAvailabilityOf judges one platform now (TS judge): credential
// verdicts per enabled account, quota exhausted per ready account, cooldown
// table rows; status order no_account → accounts_off → credential_* →
// out_of_credits → cooling → ready.
func (c *Catalog) platformAvailabilityOf(ctx context.Context, plat *store.PlatformRow, provs []store.ProviderRow, cooldowns map[string]int64, now int64) platformAvailability {
	av := platformAvailability{cooling: map[string]int64{}, spent: map[string]int64{}}
	if plat == nil || !kindRegistered(plat.Kind) {
		av.state = stateMissingPlatform
		return av
	}
	if len(provs) == 0 {
		av.state = stateNoAccount
		return av
	}
	// Weight order: heaviest first, stable (ListProviders already orders so,
	// but sort explicitly so callers passing raw rows get the same answer).
	ordered := append([]store.ProviderRow(nil), provs...)
	sortRowsByWeight(ordered)
	for _, row := range ordered {
		if until := cooldowns[row.ID]; until > now {
			av.cooling[row.ID] = until
		}
		if !row.Enabled {
			continue
		}
		j := accountJudgement{row: row, verdict: CredentialVerdictOf(ctx, c.Keys, InferWithForRow(ManifestsOf(c.Hooks), row), row.ID, now)}
		j.coolingUntil = av.cooling[row.ID]
		av.enabled = append(av.enabled, j)
	}
	if len(av.enabled) == 0 {
		av.state = stateAccountsOff
		return av
	}
	expired := 0
	readyCount := 0
	for i := range av.enabled {
		j := &av.enabled[i]
		if j.verdict == verdictOK {
			readyCount++
			j.probe = readQuotaProbeOf(ctx, c.cacheReader(), j.row.ID)
			if quotaExhaustedProbe(j.probe) {
				j.spent = true
				j.spentUntil = quotaRecoveryAtMs(j.probe, j.coolingUntil, now)
				av.spent[j.row.ID] = j.spentUntil
			}
		}
		if j.verdict == verdictOK || j.verdict == verdictUnknown {
			av.serving = append(av.serving, *j)
		}
		if j.verdict == verdictExpired {
			expired++
		}
		if j.verdict == verdictOK && !j.spent && j.coolingUntil <= now {
			av.usable = append(av.usable, *j)
		}
	}
	if len(av.serving) == 0 {
		if expired > 0 {
			av.state = stateCredentialExpired
		} else {
			av.state = stateNoCredential
		}
		return av
	}
	if readyCount == 0 {
		av.state = stateCredentialUnknown
		return av
	}
	allSpent := true
	anyCooling := false
	for _, j := range av.enabled {
		if j.verdict != verdictOK {
			continue
		}
		if !j.spent {
			allSpent = false
		}
		if j.coolingUntil > now {
			anyCooling = true
		}
	}
	if allSpent {
		av.state = stateOutOfCredits
	} else if len(av.usable) == 0 && anyCooling {
		av.state = stateCooling
	} else {
		av.state = stateReady
	}
	if av.state == stateOutOfCredits || av.state == stateCooling {
		av.untilMs = recoveryTimeOf(av.enabled, allSpent, now)
	}
	return av
}

func sortRowsByWeight(rows []store.ProviderRow) {
	// stable insertion sort keeps tie order; row counts are tiny
	for i := 1; i < len(rows); i++ {
		for j := i; j > 0 && rows[j].Weight > rows[j-1].Weight; j-- {
			rows[j], rows[j-1] = rows[j-1], rows[j]
		}
	}
}

func recoveryTimeOf(judged []accountJudgement, allSpent bool, now int64) int64 {
	var earliest int64
	for _, j := range judged {
		if j.verdict != verdictOK {
			continue
		}
		var at int64
		if allSpent {
			at = quotaRecoveryAtMs(j.probe, j.coolingUntil, now)
		} else if j.coolingUntil > now {
			at = j.coolingUntil
		}
		if at > now && (earliest == 0 || at < earliest) {
			earliest = at
		}
	}
	return earliest
}
