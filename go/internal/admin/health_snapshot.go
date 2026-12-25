package admin

// health_snapshot.go — the in-memory /health account snapshot (TS
// HealthSnapshot in lib/platform/health-snapshot.ts + lib/core/health-cache.ts
// + lib/runtime/health.ts applyPartial/applyPluginPartial).
//
// Shape (TS HealthSnapshot):
//   - platforms: kind → account id → that account's row. Vendor-owned kinds
//     (minimax/qoder/workbuddy/zcode) write their own vendor-shaped row here.
//   - plugins: plugin id → account id → the quota plugin's conclusion.
//     Open-platform rows (kind "openai" — TS OPEN_PLATFORM_KIND_NAME) have no
//     named bucket: their quota conclusion lives in the plugin bucket.
//
// Go's data source today is only the quotaProbe plugin (no vendor health
// fetchers in Go yet), so vendor-kind rows in platforms use the quotaProbe
// row shape instead of the TS vendor-specific row; that is a recorded gap,
// not invented data. Open-platform rows follow the TS plugin bucket shape
// keyed by the real matched plugin id.
//
// Atomic refresh: every round builds its partial snapshot off to the side
// (healthRoundBuilder, one goroutine per account) and commits it once under
// hs.mu. Readers (HealthAccountSnapshot / HealthPluginSnapshot /
// healthSnapshotAt) therefore see either the previous complete snapshot or
// the new complete snapshot — never a half-updated table or an old at with
// new data. A full round replaces data + at together (accounts not probed
// are naturally absent → null); a partial platform/account round merges only
// its scope rows into a copy, keeping every other row until the next full
// round. A failed or panicking round commits nothing.
//
// In memory only, like the TS health cache: quota is upstream's live number,
// not state of ours; a restart starts empty. Logout/delete removes the
// account's rows from both buckets (thorough delete of derived state).

import (
	"context"
	"encoding/json"
	"sort"
	"strings"
	"sync"
	"time"

	"agentfacade/internal/store"
)

type healthSnapshot struct {
	mu        sync.Mutex
	platforms map[string]map[string]any
	plugins   map[string]map[string]any
	at        time.Time
}

func (s *service) healthSnapshotOf() *healthSnapshot {
	s.healthMu.Lock()
	defer s.healthMu.Unlock()
	if s.healthState == nil {
		s.healthState = &healthSnapshot{
			platforms: map[string]map[string]any{},
			plugins:   map[string]map[string]any{},
		}
	}
	return s.healthState
}

// snapshotKindOf names the table a row belongs to: the platform's kind
// (TS template.kind), falling back to the account row's own kind.
func snapshotKindOf(platform store.PlatformRow, row store.ProviderRow) string {
	kind := strings.ToLower(strings.TrimSpace(platform.Kind))
	if kind == "" {
		kind = strings.ToLower(strings.TrimSpace(row.Kind))
	}
	return kind
}

// snapshotValueOf converts one probe row into the wire-shaped map stored in
// the snapshot (through JSON so the stored value is independent of the row
// pointer; no credentials — a quota probe row never holds any).
func snapshotValueOf(row *quotaProbeRow) (any, bool) {
	if row == nil {
		return nil, false
	}
	raw, err := json.Marshal(row)
	if err != nil {
		return nil, false
	}
	var value map[string]any
	if err := json.Unmarshal(raw, &value); err != nil {
		return nil, false
	}
	return value, true
}

// healthScopeRow is one account the current partial round touched: the
// commit merge uses it to set/delete exactly that account's row (TS
// applyPartial/applyPluginPartial iterate the platform's rows).
type healthScopeRow struct {
	kind         string
	accountID    string
	pluginBucket bool
}

// healthRoundBuilder builds one round's partial snapshot. Goroutines probe
// concurrently and write through the builder's mutex; nothing here is
// visible to readers until commitFullSnapshot / commitPartialSnapshot runs.
type healthRoundBuilder struct {
	mu        sync.Mutex
	platforms map[string]map[string]any
	plugins   map[string]map[string]any
	// cacheRows holds each accounted account's serialized quota:<id> cache
	// value, written to the store only after the snapshot commit.
	cacheRows map[string]string
	// missed marks in-scope accounts that were probed but produced no usable
	// answer (probe panic / unrecognized state): their stale cache row is
	// deleted at flush time and they get no snapshot row.
	missed map[string]bool
}

func newHealthRoundBuilder() *healthRoundBuilder {
	return &healthRoundBuilder{
		platforms: map[string]map[string]any{},
		plugins:   map[string]map[string]any{},
		cacheRows: map[string]string{},
		missed:    map[string]bool{},
	}
}

// recordQuota stages one account's quotaProbe conclusion: the snapshot row
// (platforms[kind] or plugins[pluginID]) and the serialized cache value
// quota:<accountId>. Nothing reaches the store until flushQuotaCache runs
// after the snapshot commit, so a failed round leaves no new cache residue.
func (b *healthRoundBuilder) recordQuota(pluginBucket bool, bucket, accountID string, row *quotaProbeRow) bool {
	value, ok := snapshotValueOf(row)
	if !ok || bucket == "" || accountID == "" {
		return false
	}
	raw, err := json.Marshal(row)
	if err != nil {
		return false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	tables := b.platforms
	if pluginBucket {
		tables = b.plugins
	}
	table := tables[bucket]
	if table == nil {
		table = map[string]any{}
		tables[bucket] = table
	}
	table[accountID] = value
	b.cacheRows[accountID] = string(raw)
	delete(b.missed, accountID)
	return true
}

// markMissed records that an in-scope account was probed but produced no
// usable answer (probe panic or an unrecognized state): the account gets no
// new snapshot row and its quota cache row is cleared at flush time, without
// disturbing any other account or aborting the round.
func (b *healthRoundBuilder) markMissed(accountID string) {
	if accountID == "" {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	for bucket, table := range b.platforms {
		delete(table, accountID)
		if len(table) == 0 {
			delete(b.platforms, bucket)
		}
	}
	for bucket, table := range b.plugins {
		delete(table, accountID)
		if len(table) == 0 {
			delete(b.plugins, bucket)
		}
	}
	delete(b.cacheRows, accountID)
	b.missed[accountID] = true
}

func cloneSnapshotTables(src map[string]map[string]any) map[string]map[string]any {
	out := make(map[string]map[string]any, len(src))
	for key, table := range src {
		if len(table) == 0 {
			continue
		}
		copied := make(map[string]any, len(table))
		for id, value := range table {
			copied[id] = value
		}
		out[key] = copied
	}
	return out
}

// commitFullSnapshot replaces the whole visible snapshot (data + at) in one
// locked step. Accounts the round did not get a row for are absent → /health
// renders null (TS refreshHealthSnapshot's emptySnapshot + applyPartial).
func (s *service) commitFullSnapshot(partial *healthRoundBuilder, at time.Time) {
	hs := s.healthSnapshotOf()
	hs.mu.Lock()
	defer hs.mu.Unlock()
	hs.platforms = cloneSnapshotTables(partial.platforms)
	hs.plugins = cloneSnapshotTables(partial.plugins)
	hs.at = at
}

// commitPartialSnapshot merges a platform/account round into a copy of the
// previous snapshot: only the accounts in scope get replaced/deleted (TS
// applyPartial / applyPluginPartial); every other account keeps last round's
// row until the next full round (never a spurious null for unprobed
// accounts). Open-platform scope rows use the plugin bucket: the new partial
// row lands under its plugin id and the account is removed from every other
// plugin table (TS applyPluginPartial's two-sided cleanup).
func (s *service) commitPartialSnapshot(partial *healthRoundBuilder, scope []healthScopeRow, at time.Time) {
	hs := s.healthSnapshotOf()
	hs.mu.Lock()
	defer hs.mu.Unlock()
	platforms := cloneSnapshotTables(hs.platforms)
	plugins := cloneSnapshotTables(hs.plugins)
	for _, sc := range scope {
		if sc.accountID == "" {
			continue
		}
		if sc.pluginBucket {
			foundPlugin := ""
			var value any
			for pid, table := range partial.plugins {
				if v, ok := table[sc.accountID]; ok {
					foundPlugin = pid
					value = v
					break
				}
			}
			for pid, table := range plugins {
				delete(table, sc.accountID)
				if len(table) == 0 {
					delete(plugins, pid)
				}
			}
			if foundPlugin != "" {
				table := plugins[foundPlugin]
				if table == nil {
					table = map[string]any{}
					plugins[foundPlugin] = table
				}
				table[sc.accountID] = value
			}
			continue
		}
		var value any
		found := false
		if table := partial.platforms[sc.kind]; table != nil {
			value, found = table[sc.accountID]
		}
		if !found {
			if table := platforms[sc.kind]; table != nil {
				delete(table, sc.accountID)
				if len(table) == 0 {
					delete(platforms, sc.kind)
				}
			}
			continue
		}
		table := platforms[sc.kind]
		if table == nil {
			table = map[string]any{}
			platforms[sc.kind] = table
		}
		table[sc.accountID] = value
	}
	hs.platforms = platforms
	hs.plugins = plugins
	hs.at = at
}

// putAccountSnapshot records one account's probe conclusion directly in the
// platforms table (legacy/direct writer + tests seeding non-plugin rows).
// The reflective round writer goes through healthRoundBuilder and commits
// atomically; open-platform rounds write the plugins table via putPlugin.
func (s *service) putAccountSnapshot(kind, accountID string, row *quotaProbeRow) {
	value, ok := snapshotValueOf(row)
	if !ok || kind == "" || accountID == "" {
		return
	}
	hs := s.healthSnapshotOf()
	hs.mu.Lock()
	defer hs.mu.Unlock()
	table := hs.platforms[kind]
	if table == nil {
		table = map[string]any{}
		hs.platforms[kind] = table
	}
	table[accountID] = value
}

// putPluginAccountSnapshot records one account's row directly in the plugin
// bucket (plugins[pluginID][accountID]).
func (s *service) putPluginAccountSnapshot(pluginID, accountID string, row *quotaProbeRow) {
	value, ok := snapshotValueOf(row)
	if !ok || pluginID == "" || accountID == "" {
		return
	}
	hs := s.healthSnapshotOf()
	hs.mu.Lock()
	defer hs.mu.Unlock()
	table := hs.plugins[pluginID]
	if table == nil {
		table = map[string]any{}
		hs.plugins[pluginID] = table
	}
	table[accountID] = value
}

func deletePluginAccountLocked(hs *healthSnapshot, accountID string) {
	for pid, table := range hs.plugins {
		delete(table, accountID)
		if len(table) == 0 {
			delete(hs.plugins, pid)
		}
	}
}

// forgetAccountSnapshotByID drops every in-memory snapshot row an account
// owns, across all platform kinds and every plugin table (logout/delete =
// thorough delete: derived state must not outlive the account or leak onto a
// later login). Every other account's rows stay.
func (s *service) forgetAccountSnapshotByID(accountID string) {
	if accountID == "" {
		return
	}
	hs := s.healthSnapshotOf()
	hs.mu.Lock()
	defer hs.mu.Unlock()
	for kind, table := range hs.platforms {
		delete(table, accountID)
		if len(table) == 0 {
			delete(hs.platforms, kind)
		}
	}
	deletePluginAccountLocked(hs, accountID)
}

func (s *service) healthSnapshotAt() time.Time {
	hs := s.healthSnapshotOf()
	hs.mu.Lock()
	defer hs.mu.Unlock()
	return hs.at
}

func copySnapshotValue(value any) any {
	if raw, err := json.Marshal(value); err == nil {
		var copyValue any
		if json.Unmarshal(raw, &copyValue) == nil {
			return copyValue
		}
	}
	return value
}

// lookupAccountSnapshotLocked finds one account's row: platforms[kind]
// first, then plugins[kind] (a call with a plugin id), then — for the open
// platform kind, whose rows live under plugin ids — every plugin table by
// account id (TS snapshotEntry reads platforms[kind]; Go's quota round puts
// open-platform rows in plugins[pluginId], so /health's kind-keyed read face
// resolves them here).
func lookupAccountSnapshotLocked(hs *healthSnapshot, kind, accountID string) (any, bool) {
	if table := hs.platforms[kind]; table != nil {
		if value, ok := table[accountID]; ok {
			return value, true
		}
	}
	if table := hs.plugins[kind]; table != nil {
		if value, ok := table[accountID]; ok {
			return value, true
		}
	}
	if kind == openPlatformKindName {
		ids := make([]string, 0, len(hs.plugins))
		for pid := range hs.plugins {
			ids = append(ids, pid)
		}
		sort.Strings(ids)
		for _, pid := range ids {
			if value, ok := hs.plugins[pid][accountID]; ok {
				return value, true
			}
		}
	}
	return nil, false
}

// HealthAccountSnapshot is one account's snapshot row from the in-memory
// health snapshot (TS snapshotEntry). ok=false means this round did not get
// one — /health renders null, never fabricates. Reads one committed
// snapshot state: at and data always come from the same round.
func (s *service) HealthAccountSnapshot(ctx context.Context, kind, accountID string) (any, bool) {
	kind = strings.ToLower(strings.TrimSpace(kind))
	if kind == "" || accountID == "" {
		return nil, false
	}
	hs := s.healthSnapshotOf()
	hs.mu.Lock()
	value, found := lookupAccountSnapshotLocked(hs, kind, accountID)
	if found {
		value = copySnapshotValue(value)
	}
	hs.mu.Unlock()
	if !found {
		return nil, false
	}
	return value, true
}

// HealthPluginSnapshot reads one account's row from the plugin bucket
// (TS snapshot.plugins[pluginId][accountID]). Exported for the /health
// wiring: the existing HealthAccountSnapshot(kind, accountID) interface
// cannot name a plugin id for open-platform rows, so main.go's adapter can
// call this when it knows the matched quota plugin id; until wired,
// HealthAccountSnapshot(kind="openai", accountID) already resolves the same
// row through the plugin tables.
func (s *service) HealthPluginSnapshot(ctx context.Context, pluginID, accountID string) (any, bool) {
	pluginID = strings.TrimSpace(pluginID)
	if pluginID == "" || accountID == "" {
		return nil, false
	}
	hs := s.healthSnapshotOf()
	hs.mu.Lock()
	var value any
	found := false
	if table := hs.plugins[pluginID]; table != nil {
		value, found = table[accountID]
	}
	if found {
		value = copySnapshotValue(value)
	}
	hs.mu.Unlock()
	if !found {
		return nil, false
	}
	return value, true
}
