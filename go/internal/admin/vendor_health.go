package admin

// vendor_health.go — the four simulated-client vendors' health snapshot rows
// (TS lib/minimax/health.ts, lib/qoder/health.ts, lib/workbuddy/health.ts,
// lib/zcode/health.ts).
//
// A vendor kind's snapshot row is that vendor's own shape, written by its
// plugin's `health` hook (plugins/<vendor>/index.js, the Go-plugin translation
// of the TS health objects). It is not the unified QuotaProbe row: the panel
// reads vendor-specific cells (minimax balanceProbe/tokenPlanProbe/credits/
// points/creditFallbackEnabled, qoder account/credits/quota, workbuddy
// credits/resources, zcode quota/claim).
//
// The quota:<accountId> cache keeps the unified quotaProbeRow shape the Go
// balance/expiry read faces consume. quotaProbeFromHealth derives that row
// from the same health row (the mapping the TS kinds' quotas()/outOfCredits()/
// recoverAt() and the plugins' old quotaProbe export applied), so a round asks
// each vendor account's upstream once instead of twice.

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"
	"time"

	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

const (
	vendorKindMinimax   = "minimax"
	vendorKindQoder     = "qoder"
	vendorKindWorkbuddy = "workbuddy"
	vendorKindZcode     = "zcode"
)

// isVendorHealthKind reports whether kind has a vendor-specific health row
// shape (the four simulated-client kinds).
// vendorHealthFamily maps a platform kind to its vendor health shape
// family. Multi-platform plugins register several kinds (qoder-cn,
// workbuddy-ai, ...), so the family match accepts the kind word and its
// dash-separated variants rather than only the legacy base kind.
func vendorHealthFamily(kind string) string {
	k := strings.ToLower(strings.TrimSpace(kind))
	switch {
	case k == vendorKindMinimax:
		return vendorKindMinimax
	case k == vendorKindQoder || strings.HasPrefix(k, vendorKindQoder+"-"):
		return vendorKindQoder
	case k == vendorKindWorkbuddy || strings.HasPrefix(k, vendorKindWorkbuddy+"-"):
		return vendorKindWorkbuddy
	case k == vendorKindZcode:
		return vendorKindZcode
	}
	return ""
}

func isVendorHealthKind(kind string) bool {
	return vendorHealthFamily(kind) != ""
}

// findVendorHealthPlugin returns the active plugin registered for kind that
// exports the health hook (TS healthOf(kind)): an active plugin whose manifest
// kind equals the row kind. Empty means no plugin can answer health for this
// kind (the caller keeps the legacy quotaProbe path).
func findVendorHealthPlugin(lister PluginLister, row store.ProviderRow, kind string) string {
	if lister == nil {
		return ""
	}
	checker, ok := lister.(hookChecker)
	if !ok {
		return ""
	}
	preferred := resolvePluginID(lister, row, kind)
	if preferred != "" && checker.HasHook(preferred, "health") {
		if st, ok := lister.PluginStateOf(preferred); !ok || st == pluginrt.StateActive {
			return preferred
		}
	}
	for _, p := range lister.List() {
		pid := p.Manifest.ID
		if pid == "" || func() bool { _, ok := p.Manifest.PlatformEntryForKind(kind); return ok }() == false {
			continue
		}
		if st, ok := lister.PluginStateOf(pid); ok && st != pluginrt.StateActive {
			continue
		}
		if !checker.HasHook(pid, "health") {
			continue
		}
		return pid
	}
	return ""
}

// callVendorHealth calls one vendor plugin's health hook for an account. The
// returned object is the vendor-shaped snapshot row (unmodified).
func (s *service) callVendorHealth(
	ctx context.Context,
	caller pluginCaller,
	pluginID string,
	row store.ProviderRow,
	platform store.PlatformRow,
) (map[string]any, error) {
	raw, err := caller.CallForAccount(s.callCtxForRow(ctx, row), pluginID, row.ID, "health", map[string]any{
		"accountId": row.ID,
		"id":        row.ID,
		"platform":  platform.RouteAddress,
		"kind":      platform.Kind,
	})
	if err != nil {
		return nil, err
	}
	if len(raw) == 0 {
		return nil, fmt.Errorf("health hook returned no answer")
	}
	var value map[string]any
	if err := json.Unmarshal(raw, &value); err != nil {
		return nil, fmt.Errorf("health hook answer is not a JSON object: %w", err)
	}
	if value == nil {
		return nil, fmt.Errorf("health hook returned null, not an object")
	}
	return value, nil
}

// quotaProbeFromHealth derives the unified quotaProbeRow (the quota cache row)
// from one vendor health row. It never invents data: probes that were not ok
// map to their conclusion state, and missing cells stay null/empty.
// regionWordOfKind derives the legacy region display word from a
// platform entry kind for quota-summary derivation only (currency
// unit): international entry kinds carry an en/global/intl segment.
// The host itself stores and passes no region anywhere else.
func regionWordOfKind(kind string) string {
	k := strings.ToLower(strings.TrimSpace(kind))
	for _, seg := range strings.FieldsFunc(k, func(r rune) bool {
		return r == '-' || r == '_' || r == '.'
	}) {
		switch seg {
		case "en", "global", "intl", "international":
			return "en"
		}
	}
	return ""
}
func quotaProbeFromHealth(kind string, value map[string]any, region string) *quotaProbeRow {
	switch vendorHealthFamily(kind) {
	case vendorKindMinimax:
		return quotaProbeFromMinimaxHealth(value, region)
	case vendorKindQoder:
		return quotaProbeFromQoderHealth(value, region)
	case vendorKindWorkbuddy:
		return quotaProbeFromWorkbuddyHealth(value, region)
	case vendorKindZcode:
		return quotaProbeFromZcodeHealth(value, region)
	}
	return &quotaProbeRow{State: "unknown"}
}

// --- minimax ---

func quotaProbeFromMinimaxHealth(h map[string]any, region string) *quotaProbeRow {
	row := &quotaProbeRow{}
	balanceProbe := mapAt(h, "balanceProbe")
	planProbe := mapAt(h, "tokenPlanProbe")
	balanceState := strAt(balanceProbe, "state")
	planState := strAt(planProbe, "state")
	// TS minimax health: 任一 unauthorized → unauthorized；任一 failed → unknown。
	if balanceState == "unauthorized" || planState == "unauthorized" {
		msg := strAt(planProbe, "message")
		if balanceState == "unauthorized" {
			msg = strAt(balanceProbe, "message")
		}
		row.State = "unauthorized"
		row.Message = msg
		return row
	}
	if balanceState == "failed" || planState == "failed" {
		msg := strAt(planProbe, "message")
		if balanceState == "failed" {
			msg = strAt(balanceProbe, "message")
		}
		row.State = "unknown"
		row.Message = msg
		return row
	}
	if balanceState == "missing" && planState == "missing" {
		row.State = "missing"
		return row
	}
	nowMs := time.Now().UnixMilli()
	ledger := sliceAt(h, "credits")
	var lots []map[string]any
	for _, lv := range ledger {
		if lot := asMap(lv); lot != nil {
			lots = append(lots, lot)
		}
	}
	// Windows from tokenPlan.value (already computed by the plugin fetch).
	var windows []tokenPlanWindowJSON
	spentRows := [][2]float64{}
	if planState == "ok" {
		planValue := mapAt(h, "tokenPlan")
		for _, wv := range sliceAt(planValue, "windows") {
			w := asMap(wv)
			if w == nil {
				continue
			}
			label := strAt(w, "model")
			if strings.EqualFold(strings.TrimSpace(label), "video") {
				continue
			}
			intervalPct := math.Round(numAt(w, "intervalPercent"))
			weeklyPct := math.Round(numAt(w, "weeklyPercent"))
			windows = append(windows, tokenPlanWindowJSON{
				Label: label, Kind: "interval", RemainingPercent: int32(intervalPct),
				ResetsAt: timeMsAt(w, "intervalEndsAt"),
			})
			windows = append(windows, tokenPlanWindowJSON{
				Label: label, Kind: "weekly", RemainingPercent: int32(weeklyPct),
				ResetsAt: timeMsAt(w, "weeklyEndsAt"),
			})
			spentRows = append(spentRows, [2]float64{intervalPct, weeklyPct})
		}
	}
	if balanceState == "ok" {
		if balValue := mapAt(h, "balance"); balValue != nil {
			row.Balance = minimaxBalanceSummary(balValue, lots, region, nowMs)
		}
	}
	if len(windows) > 0 {
		row.TokenPlan = &tokenPlanJSON{Windows: windows}
	}
	allSpent := len(spentRows) > 0
	for _, pcts := range spentRows {
		if !(pcts[0] <= 0 || pcts[1] <= 0) {
			allSpent = false
			break
		}
	}
	points, pointsKnown := numberOrNil(mapAt(h, "points"), "amount")
	fallback, fallbackKnown := boolAt(mapAt(h, "creditFallbackEnabled"), "enabled")
	hasCredit := pointsKnown && points > 0 && fallbackKnown && fallback
	if allSpent && !hasCredit {
		row.State = "no_quota"
		return row
	}
	row.State = "ok"
	return row
}

func minimaxBalanceSummary(balance map[string]any, ledger []map[string]any, region string, nowMs int64) *balanceSummaryJSON {
	unit := "CNY"
	if strings.EqualFold(strings.TrimSpace(region), "en") {
		unit = "USD"
	}
	lots := []balanceLotJSON{}
	nextExpiryAt := int64(0)
	for _, lot := range ledger {
		expireAt := int64(numAt(lot, "expireAtMs"))
		if expireAt > 0 && expireAt <= nowMs {
			continue
		}
		remaining := numAt(lot, "remaining")
		source := "账户积分"
		if int64(numAt(lot, "creditType")) == 2 {
			source = "签到积分"
		}
		status := "已用完"
		if remaining > 0 {
			status = "有效"
		}
		lots = append(lots, balanceLotJSON{
			ID:          fmt.Sprintf("minimax-credit-%d", len(lots)),
			SourceLabel: source,
			Remaining:   remaining,
			ExpiresAt:   expireAt,
			Status:      status,
		})
		if expireAt > 0 && (nextExpiryAt == 0 || expireAt < nextExpiryAt) {
			nextExpiryAt = expireAt
		}
	}
	available := numAt(balance, "available")
	return &balanceSummaryJSON{
		Available:    available,
		Total:        available,
		Used:         0,
		Unit:         unit,
		Lots:         lots,
		NextExpiryAt: nextExpiryAt,
		Note:         "MiniMax 钱包余额 + 签到积分",
	}
}

// --- qoder ---

func quotaProbeFromQoderHealth(h map[string]any, _ string) *quotaProbeRow {
	row := &quotaProbeRow{}
	probe := mapAt(h, "quota")
	switch strAt(probe, "state") {
	case "missing":
		row.State = "missing"
		return row
	case "unauthorized":
		row.State = "unauthorized"
		row.Message = strAt(probe, "message")
		return row
	case "failed":
		row.State = "unknown"
		row.Message = strAt(probe, "message")
		return row
	case "ok":
	default:
		row.State = "unknown"
		return row
	}
	credits := mapAt(h, "credits")
	row.State = "ok"
	if credits == nil {
		return row
	}
	if exceeded, _ := boolAt(credits, "quotaExceeded"); exceeded {
		row.State = "no_quota"
		return row
	}
	plan := mapAt(credits, "plan")
	addOn := mapAt(credits, "addOn")
	planRemaining := numAt(plan, "remaining")
	addOnRemaining := numAt(addOn, "remaining")
	row.Balance = &balanceSummaryJSON{
		Available: planRemaining + addOnRemaining,
		Total:     numAt(plan, "total") + numAt(addOn, "total"),
		Used:      numAt(plan, "used") + numAt(addOn, "used"),
		Unit:      "credits",
		Lots: []balanceLotJSON{
			{ID: "qoder-plan", SourceLabel: "套餐额度", Remaining: planRemaining, ExpiresAt: 0, Status: lotStatus(planRemaining > 0)},
			{ID: "qoder-addon", SourceLabel: "加油包", Remaining: addOnRemaining, ExpiresAt: 0, Status: lotStatus(addOnRemaining > 0)},
		},
		NextExpiryAt: 0,
		Note:         "Qoder 套餐额度 + 加油包",
	}
	return row
}

func lotStatus(usable bool) string {
	if usable {
		return "可用"
	}
	return "已用尽"
}

// --- workbuddy ---

func quotaProbeFromWorkbuddyHealth(h map[string]any, _ string) *quotaProbeRow {
	row := &quotaProbeRow{}
	probe := mapAt(h, "resources")
	switch strAt(probe, "state") {
	case "missing":
		row.State = "missing"
		return row
	case "unauthorized":
		row.State = "unauthorized"
		row.Message = strAt(probe, "message")
		return row
	case "failed":
		row.State = "unknown"
		row.Message = strAt(probe, "message")
		return row
	case "ok":
	default:
		row.State = "unknown"
		return row
	}
	value := mapAt(probe, "value")
	row.State = "ok"
	if value == nil {
		return row
	}
	total := numAt(value, "total")
	lots := []balanceLotJSON{}
	nextExpiryAt := int64(0)
	for i, lv := range sliceAt(value, "lots") {
		lot := asMap(lv)
		if lot == nil {
			continue
		}
		id := strAt(lot, "id")
		if id == "" {
			id = fmt.Sprintf("wb-lot-%d", i)
		}
		name := strAt(lot, "name")
		if name == "" {
			name = fmt.Sprintf("批次 %d", i+1)
		}
		remaining := numAt(lot, "remaining")
		expiresAt := int64(numAt(lot, "expiresAt"))
		active := true
		if b, ok := boolAt(lot, "active"); ok {
			active = b
		}
		status := "已失效"
		if active && remaining > 0 {
			status = "有效"
		}
		lots = append(lots, balanceLotJSON{
			ID: id, SourceLabel: name, Remaining: remaining, ExpiresAt: expiresAt, Status: status,
		})
		if expiresAt > 0 && (nextExpiryAt == 0 || expiresAt < nextExpiryAt) {
			nextExpiryAt = expiresAt
		}
	}
	used := 0.0
	groupParts := []string{}
	for _, gv := range sliceAt(value, "groups") {
		g := asMap(gv)
		if g == nil {
			continue
		}
		used += numAt(g, "used")
		name := strAt(g, "name")
		if name == "" {
			name = strAt(g, "kind")
		}
		groupParts = append(groupParts, fmt.Sprintf("%s：%s", name, formatNum(numAt(g, "remaining"))))
	}
	groupSummary := strings.Join(groupParts, "，")
	plan := strAt(value, "plan")
	note := ""
	switch {
	case plan != "" && groupSummary != "":
		note = plan + "（" + groupSummary + "）"
	case plan != "":
		note = plan
	case groupSummary != "":
		note = groupSummary
	}
	row.Balance = &balanceSummaryJSON{
		Available:    total,
		Total:        total,
		Used:         used,
		Unit:         "credits",
		Lots:         lots,
		NextExpiryAt: nextExpiryAt,
		Note:         note,
	}
	if total <= 0 {
		row.State = "no_quota"
	}
	return row
}

// --- zcode ---

func quotaProbeFromZcodeHealth(h map[string]any, _ string) *quotaProbeRow {
	row := &quotaProbeRow{}
	probe := mapAt(h, "quota")
	switch strAt(probe, "state") {
	case "missing":
		row.State = "missing"
		return row
	case "unauthorized":
		row.State = "unauthorized"
		row.Message = strAt(probe, "message")
		return row
	case "failed":
		row.State = "unknown"
		row.Message = strAt(probe, "message")
		return row
	case "ok":
	default:
		row.State = "unknown"
		return row
	}
	value := mapAt(probe, "value")
	row.State = "ok"
	if value == nil {
		return row
	}
	buckets := sliceAt(value, "buckets")
	if len(buckets) == 0 {
		if pending := zcodePendingPlanOf(value, time.Now().UnixMilli()); pending != nil {
			row.State = "no_quota"
			row.Message = fmt.Sprintf(
				"已领到「%s」，%s 生效（%s token）",
				pending.name,
				time.UnixMilli(pending.effectiveAtMs).UTC().Format("2006-01-02T15:04:05.000Z"),
				formatNum(pending.grantUnits),
			)
			row.RecoverAtMs = pending.effectiveAtMs
			return row
		}
		row.State = "no_quota"
		row.Message = zcodeClaimNoteOf(mapAt(h, "claim"))
		return row
	}
	lots := []balanceLotJSON{}
	available, total, used := 0.0, 0.0, 0.0
	nextExpiryAt := int64(0)
	for i, bv := range buckets {
		bucket := asMap(bv)
		if bucket == nil {
			continue
		}
		showName := strAt(bucket, "showName")
		if showName == "" {
			showName = "额度桶"
		}
		remaining := numAt(bucket, "remaining")
		expiresAt := timeMsAt(bucket, "expiresAt")
		lots = append(lots, balanceLotJSON{
			ID:          fmt.Sprintf("zcode-bucket-%d", i),
			SourceLabel: showName,
			Remaining:   remaining,
			ExpiresAt:   expiresAt,
			Status:      "有效",
		})
		available += remaining
		total += numAt(bucket, "total")
		used += numAt(bucket, "used")
		if expiresAt > 0 && (nextExpiryAt == 0 || expiresAt < nextExpiryAt) {
			nextExpiryAt = expiresAt
		}
	}
	row.Balance = &balanceSummaryJSON{
		Available:    available,
		Total:        total,
		Used:         used,
		Unit:         "token",
		Lots:         lots,
		NextExpiryAt: nextExpiryAt,
		Note:         "Start Plan 的额度桶",
	}
	return row
}

type zcodePendingPlan struct {
	name          string
	effectiveAtMs int64
	grantUnits    float64
}

func zcodePendingPlanOf(value map[string]any, nowMs int64) *zcodePendingPlan {
	var best *zcodePendingPlan
	for _, pv := range sliceAt(value, "plans") {
		plan := asMap(pv)
		if plan == nil || !strings.EqualFold(strings.TrimSpace(strAt(plan, "status")), "active") {
			continue
		}
		var times []int64
		grantUnits := 0.0
		for _, ev := range sliceAt(plan, "entitlements") {
			ent := asMap(ev)
			if ent == nil {
				continue
			}
			effectiveAt := strAt(ent, "effectiveAt")
			if effectiveAt == "" {
				continue
			}
			at := parseTimeMs(effectiveAt)
			if at == 0 {
				continue
			}
			times = append(times, at)
			grantUnits += numAt(ent, "grantUnits")
		}
		if len(times) == 0 {
			continue
		}
		hasActive := false
		for _, at := range times {
			if at <= nowMs {
				hasActive = true
				break
			}
		}
		if hasActive {
			continue
		}
		sort.Slice(times, func(i, j int) bool { return times[i] < times[j] })
		at := times[0]
		if best == nil || at < best.effectiveAtMs {
			best = &zcodePendingPlan{name: strAt(plan, "name"), effectiveAtMs: at, grantUnits: grantUnits}
		}
	}
	return best
}

func zcodeClaimNoteOf(claim map[string]any) string {
	if claim == nil {
		return ""
	}
	message := strAt(claim, "message")
	switch strAt(claim, "state") {
	case "claimed":
		name := strAt(claim, "planName")
		at := strAt(claim, "effectiveAt")
		what := ""
		if name != "" {
			what = "「" + name + "」"
		}
		when := ""
		if at != "" {
			when = "（" + at + " 生效）"
		}
		return "领取：已领到" + what + when
	case "already":
		if message != "" {
			return "领取：已领过（" + message + "）"
		}
		return "领取：已领过"
	case "none":
		if message != "" {
			return "领取：此刻没有可领的（" + message + "）"
		}
		return "领取：此刻没有可领的"
	case "captcha":
		if message == "" {
			message = "可领，但需在官方客户端点一次领取"
		}
		return "领取：" + message
	case "missing_device":
		if message != "" {
			return "领取：问不了投放（这个账号没有设备标识）（" + message + "）"
		}
		return "领取：问不了投放（这个账号没有设备标识）"
	case "unauthorized":
		if message != "" {
			return "领取：上游拒绝了这把凭据（" + message + "）"
		}
		return "领取：上游拒绝了这把凭据"
	case "failed":
		if message != "" {
			return "领取：没领成（" + message + "）"
		}
		return "领取：没领成"
	}
	return ""
}

// --- JSON helpers (plugin health rows are decoded JSON objects) ---

func asMap(v any) map[string]any {
	m, _ := v.(map[string]any)
	return m
}

func mapAt(m map[string]any, key string) map[string]any {
	if m == nil {
		return nil
	}
	return asMap(m[key])
}

func sliceAt(m map[string]any, key string) []any {
	if m == nil {
		return nil
	}
	s, _ := m[key].([]any)
	return s
}

func strAt(m map[string]any, key string) string {
	if m == nil {
		return ""
	}
	switch v := m[key].(type) {
	case string:
		return v
	case json.Number:
		return v.String()
	}
	return ""
}

func numAt(m map[string]any, key string) float64 {
	if m == nil {
		return 0
	}
	return rawNum(m[key])
}

func rawNum(v any) float64 {
	switch n := v.(type) {
	case float64:
		return n
	case float32:
		return float64(n)
	case int:
		return float64(n)
	case int64:
		return float64(n)
	case json.Number:
		f, _ := n.Float64()
		return f
	case string:
		f, err := strconv.ParseFloat(strings.TrimSpace(n), 64)
		if err == nil {
			return f
		}
	}
	return 0
}

func boolAt(m map[string]any, key string) (bool, bool) {
	if m == nil {
		return false, false
	}
	b, ok := m[key].(bool)
	return b, ok
}

func numberOrNil(m map[string]any, key string) (float64, bool) {
	if m == nil {
		return 0, false
	}
	v, ok := m[key]
	if !ok || v == nil {
		return 0, false
	}
	switch n := v.(type) {
	case float64:
		return n, true
	case int:
		return float64(n), true
	case int64:
		return float64(n), true
	case json.Number:
		f, err := n.Float64()
		return f, err == nil
	}
	return 0, false
}

func timeMsAt(m map[string]any, key string) int64 {
	if m == nil {
		return 0
	}
	return parseTimeMs(m[key])
}

func parseTimeMs(v any) int64 {
	switch t := v.(type) {
	case float64:
		if t > 0 {
			return int64(t)
		}
	case int64:
		return t
	case int:
		return int64(t)
	case string:
		s := strings.TrimSpace(t)
		if s == "" {
			return 0
		}
		if f, err := strconv.ParseFloat(s, 64); err == nil {
			return int64(f)
		}
		for _, layout := range []string{time.RFC3339Nano, time.RFC3339} {
			if at, err := time.Parse(layout, s); err == nil {
				return at.UnixMilli()
			}
		}
	}
	return 0
}

func formatNum(v float64) string {
	return strconv.FormatFloat(math.Round(v*100)/100, 'f', -1, 64)
}
