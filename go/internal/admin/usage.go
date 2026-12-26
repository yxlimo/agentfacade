package admin

// usage.go — the usage read face of AdminService (收尾单):
// GetUsageSummary / ListUsageEvents / ListUpstreamErrors.
//
// Semantics follow the TS usage surface:
//   - lib/admin/usage.ts — usageSummary (total + eight bucket dims with
//     session display labels), usageEvents, upstreamErrorGroups
//     (limit 50 default / 200 max; kind classification by status+body).
//   - lib/store/usage.ts windowSince — the single window table
//     (today = local midnight; hour/day/week/month + Nh/Nd/Nw suffixes;
//     all/total/blank = unbounded).
//   - lib/route/provider-selection/failure.ts upstreamErrorKind — the
//     status table (403+region marker → region; 401/403 → credential;
//     402 → no-balance; 429 → rate-limit; 408 → timeout; 5xx → server;
//     else request).
//
// Reads only stored snapshots (usage_event rows). Nothing here probes
// an upstream (派单 discipline for the usage/benefit faces).

import (
	"context"
	"errors"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/store"
)

// usageStore is the store face the usage RPCs forward to.
type usageStore interface {
	ListUsageEvents(ctx context.Context, upstreamID, model string, limit int64, beforeID int64, sinceMs int64) ([]store.UsageEventRow, error)
	ListUpstreamErrorGroups(ctx context.Context, sinceMs int64, limit int64) ([]store.UpstreamErrorGroupRow, error)
	ListProviders(ctx context.Context) ([]store.ProviderRow, error)
}

// sessionTitleStore is the optional face for recorded session titles used
// when a usage event has no stored session_name
type sessionTitleStore interface {
	ListExternalSessionSnapshots(ctx context.Context, limit int) ([]store.ExternalSessionSnapshotRow, error)
}

// sessionNameStore is the optional face for current session names (the
// session_name table fed by POST /v1/session-meta); table values outrank
// the per-event snapshot so a rename needs no history rewrite
type sessionNameStore interface {
	ListSessionNames(ctx context.Context) (map[string]string, error)
}

// publishedModelDisplayStore is the optional face for published-model
// display names used as primary-route bucket labels
type publishedModelDisplayStore interface {
	ListAggregateModels(ctx context.Context) ([]store.AggregateModelRow, error)
}

func (s *service) usageStoreOf() usageStore {
	st, ok := s.deps.Providers.(usageStore)
	if !ok {
		return nil
	}
	return st
}

// windowSinceMs is TS windowSince: 0 means unbounded. "today" is the
// local midnight (time.Local), matching TS local-time semantics.
func windowSinceMs(window string) int64 {
	key := strings.ToLower(strings.TrimSpace(window))
	if key == "" || key == "all" || key == "total" {
		return 0
	}
	const hour = int64(60 * 60 * 1000)
	const day = 24 * hour
	nowMs := time.Now().UnixMilli()
	if key == "today" {
		n := time.Now()
		localMidnight := time.Date(n.Year(), n.Month(), n.Day(), 0, 0, 0, 0, time.Local)
		return localMidnight.UnixMilli()
	}
	var span int64
	switch key {
	case "hour", "1h":
		span = hour
	case "day", "24h", "1d":
		span = day
	case "week", "7d":
		span = 7 * day
	case "month", "30d":
		span = 30 * day
	default:
		if m := windowSuffixRe.FindStringSubmatch(key); m != nil {
			// m[1] is digits only (regex); an overflowing span parses to 0
			// and falls through to the unbounded answer, like the manual
			// digit loop did.
			n, _ := strconv.ParseInt(m[1], 10, 64)
			switch m[2] {
			case "h":
				span = n * hour
			case "d":
				span = n * day
			default:
				span = n * 7 * day
			}
		}
	}
	if span > 0 {
		return nowMs - span
	}
	return 0
}

var windowSuffixRe = regexp.MustCompile(`^(\d+)([hdw])$`)

// usageTotals accumulates one bucket (TS addToTotals).
type usageTotals struct {
	Requests         int64
	Succeeded        int64
	Failed           int64
	PromptTokens     int64
	CompletionTokens int64
	ReasoningTokens  int64
	LatencyMsSum     int64
}

func addToTotals(t *usageTotals, e store.UsageEventRow) {
	t.Requests++
	if e.Ok {
		t.Succeeded++
	} else {
		t.Failed++
	}
	t.PromptTokens += e.PromptTokens
	t.CompletionTokens += e.CompletionTokens
	t.ReasoningTokens += e.ReasoningTokens
	t.LatencyMsSum += e.LatencyMs
}

func (t *usageTotals) tokens() int64 { return t.PromptTokens + t.CompletionTokens }

func (t *usageTotals) toProto() *adminv1.UsageSummary {
	if t == nil {
		return &adminv1.UsageSummary{}
	}
	return &adminv1.UsageSummary{
		Requests: t.Requests, Succeeded: t.Succeeded, Failed: t.Failed,
		PromptTokens: t.PromptTokens, CompletionTokens: t.CompletionTokens,
		ReasoningTokens: t.ReasoningTokens, LatencyMsSum: t.LatencyMsSum,
	}
}

type namedBucket struct {
	ID      string
	Label   string
	Summary *usageTotals
}

// ── session labels (usage.ts) ──

func countName(counter map[string]map[string]int, id, name string) {
	if id == "" || name == "" {
		return
	}
	inner, ok := counter[id]
	if !ok {
		inner = map[string]int{}
		counter[id] = inner
	}
	inner[name]++
}

func topName(counter map[string]int) string {
	best := ""
	bestCount := 0
	for name, count := range counter {
		if count > bestCount || (count == bestCount && name < best) {
			best, bestCount = name, count
		}
	}
	return best
}

// sessionLabelOf picks the stored session title for a bucket, falling back to
// the full session id when no name was ever recorded
func sessionLabelOf(id string, names map[string]int, titles map[string]string) string {
	if id == "未知" {
		return "未知"
	}
	if named := topName(names); named != "" {
		return named
	}
	if title := strings.TrimSpace(titles[id]); title != "" {
		return title
	}
	return id
}

func withUniqueLabels(buckets []namedBucket) []*adminv1.UsageBucket {
	order := append([]namedBucket(nil), buckets...)
	sort.Slice(order, func(i, j int) bool { return order[i].ID < order[j].ID })
	seen := map[string]int{}
	used := map[string]bool{}
	out := []*adminv1.UsageBucket{}
	for _, b := range order {
		n := seen[b.Label] + 1
		seen[b.Label] = n
		key := b.Label
		if n > 1 {
			key = b.Label + " #" + itoa(n)
		}
		for used[key] {
			n++
			key = b.Label + " #" + itoa(n)
		}
		seen[b.Label] = n
		used[key] = true
		out = append(out, &adminv1.UsageBucket{Key: key, Summary: b.Summary.toProto()})
	}
	return out
}

func bucketsOf(m map[string]*usageTotals, byTokens bool) []*adminv1.UsageBucket {
	out := []*adminv1.UsageBucket{}
	for key, summary := range m {
		out = append(out, &adminv1.UsageBucket{Key: key, Summary: summary.toProto()})
	}
	if byTokens {
		sort.Slice(out, func(i, j int) bool {
			at := out[i].Summary.GetPromptTokens() + out[i].Summary.GetCompletionTokens()
			bt := out[j].Summary.GetPromptTokens() + out[j].Summary.GetCompletionTokens()
			if bt != at {
				return at > bt
			}
			return out[i].Key < out[j].Key
		})
	} else {
		sort.Slice(out, func(i, j int) bool { return out[i].Key < out[j].Key })
	}
	return out
}

// ── GetUsageSummary ──

// GetUsageSummary folds the window's events into total + nine
// dimensions (TS usageSummary, plus the primary-route dimension on
// the client-requested model). The primary-route dimension keys on
// agent_model (the published-model alias the client asked for), not
// on the upstream model by_model reports, and labels each bucket with
// the published model's display name when one is known. Session,
// root-session and subagent buckets
// display the stored session name or fall back to the session id; the harness
// name dimension stays empty on the wire for older clients
func (s *service) GetUsageSummary(
	ctx context.Context,
	req *connect.Request[adminv1.GetUsageSummaryRequest],
) (*connect.Response[adminv1.GetUsageSummaryResponse], error) {
	st := s.usageStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: usage face not wired"))
	}
	since := windowSinceMs(req.Msg.GetWindow())
	upstreamID := strings.TrimSpace(req.Msg.GetUpstreamId())
	// listUsage reads the whole window (summary needs every row; the
	// store caps at 5000 by default in TS — mirrored by a generous cap
	// here via limit=0 meaning unbounded. 店里 rows for a window are
	// bounded by retention; faithful to the TS no-limit read).
	events, err := st.ListUsageEvents(ctx, upstreamID, "", 0, 0, since)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	primaryRouteDisplays := map[string]string{}
	if displayStore, ok := st.(publishedModelDisplayStore); ok {
		// A display lookup failure must not sink the summary because bucket
		// identity is the alias itself and the display name is only a label
		if models, merr := displayStore.ListAggregateModels(ctx); merr == nil {
			for _, m := range models {
				if name := strings.TrimSpace(m.DisplayName); name != "" {
					primaryRouteDisplays[strings.TrimSpace(m.ID)] = name
				}
			}
		}
	}
	sessionTitles := map[string]string{}
	if titleStore, ok := st.(sessionTitleStore); ok {
		if snaps, terr := titleStore.ListExternalSessionSnapshots(ctx, 500); terr == nil {
			for _, snap := range snaps {
				if title := strings.TrimSpace(snap.Title); title != "" {
					sessionTitles[snap.SessionID] = title
				}
			}
		}
	}
	sessionNamesCurrent := map[string]string{}
	if nameStore, ok := st.(sessionNameStore); ok {
		if current, nerr := nameStore.ListSessionNames(ctx); nerr == nil {
			sessionNamesCurrent = current
		}
	}
	parentOf := map[string]string{}
	for _, e := range events {
		if e.SessionID != "" && e.ParentSessionID != "" {
			parentOf[e.SessionID] = e.ParentSessionID
		}
	}
	rootSession := func(sessionID string) string {
		current := sessionID
		for hops := 0; hops < 32; hops++ {
			parent, ok := parentOf[current]
			if !ok || parent == current {
				break
			}
			current = parent
		}
		return current
	}
	total := &usageTotals{}
	upstreams := map[string]*usageTotals{}
	models := map[string]*usageTotals{}
	days := map[string]*usageTotals{}
	agents := map[string]*usageTotals{}
	sessions := map[string]*usageTotals{}
	parentSessions := map[string]*usageTotals{}
	subagents := map[string]*usageTotals{}
	primaryRoutes := map[string]*usageTotals{}
	sessionNames := map[string]map[string]int{}
	rootSessionNames := map[string]map[string]int{}
	subagentNames := map[string]map[string]int{}
	get := func(m map[string]*usageTotals, key string) *usageTotals {
		t, ok := m[key]
		if !ok {
			t = &usageTotals{}
			m[key] = t
		}
		return t
	}
	for _, e := range events {
		addToTotals(total, e)
		addToTotals(get(upstreams, e.UpstreamID), e)
		provider := e.UpstreamID
		if provider == "" {
			provider = e.UpstreamModel
		}
		addToTotals(get(models, provider+"/"+e.UpstreamModel), e)
		addToTotals(get(days, e.Day), e)
		addToTotals(get(agents, e.Agent), e)
		// Primary-route aggregation keys on the client-requested model so
		// every platform and upstream model behind one alias merges, unlike
		// by_model which splits by the resolved upstream model
		primaryRoute := strings.TrimSpace(e.AgentModel)
		if primaryRoute == "" {
			primaryRoute = "未知"
		}
		addToTotals(get(primaryRoutes, primaryRoute), e)
		sessionKey := e.SessionID
		if sessionKey == "" {
			sessionKey = "未知"
		}
		addToTotals(get(sessions, sessionKey), e)
		// Session labels come from the stored session_name (or a recorded
		// session title), never from the harness/agent name
		name := strings.TrimSpace(sessionNamesCurrent[e.SessionID])
		if name == "" {
			name = strings.TrimSpace(e.SessionName)
		}
		if name == "" {
			name = strings.TrimSpace(sessionTitles[e.SessionID])
		}
		countName(sessionNames, sessionKey, name)
		rootKey := "未知"
		if e.SessionID != "" {
			rootKey = rootSession(e.SessionID)
		}
		addToTotals(get(parentSessions, rootKey), e)
		// A root session's own name never comes from a subagent's name
		if e.SessionID == rootKey {
			countName(rootSessionNames, rootKey, name)
		}
		// Subagent statistics only count requests carrying an explicit
		// parent-session marker; their label is the subagent role
		// or its session id
		if e.ParentSessionID != "" {
			subKey := sessionKey
			addToTotals(get(subagents, subKey), e)
			// The subagent label is the role (agent_name snapshot), never the session name
			countName(subagentNames, subKey, strings.TrimSpace(e.AgentName))
		}
	}
	sortTokensDesc := func(buckets []*adminv1.UsageBucket) {
		sort.Slice(buckets, func(i, j int) bool {
			at, bt := buckets[i].Summary, buckets[j].Summary
			atTokens := at.GetPromptTokens() + at.GetCompletionTokens()
			btTokens := bt.GetPromptTokens() + bt.GetCompletionTokens()
			if btTokens != atTokens {
				return atTokens > btTokens
			}
			return buckets[i].Key < buckets[j].Key
		})
	}
	sessionBuckets := []namedBucket{}
	for id, summary := range sessions {
		sessionBuckets = append(sessionBuckets, namedBucket{
			ID: id, Label: sessionLabelOf(id, sessionNames[id], sessionTitles), Summary: summary,
		})
	}
	bySession := withUniqueLabels(sessionBuckets)
	sortTokensDesc(bySession)
	parentBuckets := []namedBucket{}
	for id, summary := range parentSessions {
		parentBuckets = append(parentBuckets, namedBucket{
			ID: id, Label: sessionLabelOf(id, rootSessionNames[id], sessionTitles), Summary: summary,
		})
	}
	byParent := withUniqueLabels(parentBuckets)
	sortTokensDesc(byParent)
	subBuckets := []namedBucket{}
	for id, summary := range subagents {
		subBuckets = append(subBuckets, namedBucket{
			ID: id, Label: sessionLabelOf(id, subagentNames[id], nil), Summary: summary,
		})
	}
	bySubagent := withUniqueLabels(subBuckets)
	sortTokensDesc(bySubagent)
	primaryBuckets := []namedBucket{}
	for alias, summary := range primaryRoutes {
		label := alias
		if alias != "未知" {
			if name := primaryRouteDisplays[alias]; name != "" {
				label = name
			}
		}
		primaryBuckets = append(primaryBuckets, namedBucket{
			ID: alias, Label: label, Summary: summary,
		})
	}
	byPrimaryRoute := withUniqueLabels(primaryBuckets)
	sortTokensDesc(byPrimaryRoute)
	return connect.NewResponse(&adminv1.GetUsageSummaryResponse{
		Total:           total.toProto(),
		ByUpstream:      bucketsOf(upstreams, true),
		ByModel:         bucketsOf(models, true),
		ByDay:           bucketsOf(days, false),
		ByAgent:         bucketsOf(agents, true),
		BySession:       bySession,
		ByParentSession: byParent,
		ByAgentName:     []*adminv1.UsageBucket{},
		BySubagent:      bySubagent,
		ByPrimaryRoute:  byPrimaryRoute,
	}), nil
}

// ── ListUsageEvents ──

func usageEventToProto(e store.UsageEventRow, sessionName, parentSessionName string) *adminv1.UsageEvent {
	status := itoa(int(e.Status))
	return &adminv1.UsageEvent{
		Id: e.ID, Ts: e.Ts, UpstreamId: e.UpstreamID, Model: e.UpstreamModel,
		AgentModel: e.AgentModel, Agent: e.Agent, Client: e.Client,
		PromptTokens: e.PromptTokens, CompletionTokens: e.CompletionTokens,
		ReasoningTokens: e.ReasoningTokens, LatencyMs: e.LatencyMs,
		Status: status, Error: e.Error, SessionId: e.SessionID,
		ParentSessionId: e.ParentSessionID, AgentName: e.AgentName,
		SessionName: sessionName, ParentSessionName: parentSessionName,
	}
}

func (s *service) ListUsageEvents(
	ctx context.Context,
	req *connect.Request[adminv1.ListUsageEventsRequest],
) (*connect.Response[adminv1.ListUsageEventsResponse], error) {
	st := s.usageStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: usage face not wired"))
	}
	since := windowSinceMs(req.Msg.GetWindow())
	limit := int64(req.Msg.GetLimit())
	beforeID := req.Msg.GetBeforeId()
	events, err := st.ListUsageEvents(ctx,
		strings.TrimSpace(req.Msg.GetUpstreamId()),
		strings.TrimSpace(req.Msg.GetModel()),
		limit, beforeID, since)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	// Resolve display names at read time: the current session_name table
	// wins, then the recorded snapshot title, then the event's own
	// snapshot. Resolution failures degrade to the snapshot instead of
	// sinking the listing, like the summary labels.
	current := map[string]string{}
	if nameStore, ok := st.(sessionNameStore); ok {
		if names, nerr := nameStore.ListSessionNames(ctx); nerr == nil {
			current = names
		}
	}
	titles := map[string]string{}
	if titleStore, ok := st.(sessionTitleStore); ok {
		if snaps, terr := titleStore.ListExternalSessionSnapshots(ctx, 500); terr == nil {
			for _, snap := range snaps {
				if title := strings.TrimSpace(snap.Title); title != "" {
					titles[snap.SessionID] = title
				}
			}
		}
	}
	resolve := func(sessionID, snapshot string) string {
		if name := strings.TrimSpace(current[sessionID]); name != "" {
			return name
		}
		if name := strings.TrimSpace(titles[sessionID]); name != "" {
			return name
		}
		return strings.TrimSpace(snapshot)
	}
	out := &adminv1.ListUsageEventsResponse{Events: []*adminv1.UsageEvent{}}
	for _, e := range events {
		out.Events = append(out.Events, usageEventToProto(e,
			resolve(e.SessionID, e.SessionName),
			resolve(e.ParentSessionID, "")))
	}
	return connect.NewResponse(out), nil
}

// ── ListUpstreamErrors ──

const (
	upstreamErrorLimitDefault = 50
	upstreamErrorLimitMax     = 200
)

// mergeUpstreamErrorRows normalizes raw messages and merges rows that differ
// only by a normalized message. The store does this before returning, but
// fake stores and future re-aggregation paths may hand raw rows in; merging
// here keeps total/by_status honest either way.
func mergeUpstreamErrorRows(rows []store.UpstreamErrorGroupRow) []store.UpstreamErrorGroupRow {
	type groupKey struct {
		upstreamID string
		model      string
		status     int64
		message    string
	}
	merged := map[groupKey]store.UpstreamErrorGroupRow{}
	for _, row := range rows {
		row.Message = store.NormalizeUpstreamErrorMessage(row.Message)
		key := groupKey{
			upstreamID: row.UpstreamID, model: row.Model,
			status: row.UpstreamStatus, message: row.Message,
		}
		if existing, ok := merged[key]; ok {
			existing.Count += row.Count
			if row.FirstTs < existing.FirstTs {
				existing.FirstTs = row.FirstTs
			}
			if row.LastTs > existing.LastTs {
				existing.LastTs = row.LastTs
			}
			merged[key] = existing
			continue
		}
		merged[key] = row
	}
	out := make([]store.UpstreamErrorGroupRow, 0, len(merged))
	for _, row := range merged {
		out = append(out, row)
	}
	sort.Slice(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if a.LastTs != b.LastTs {
			return a.LastTs > b.LastTs
		}
		if a.Count != b.Count {
			return a.Count > b.Count
		}
		if a.UpstreamStatus != b.UpstreamStatus {
			return a.UpstreamStatus < b.UpstreamStatus
		}
		if a.UpstreamID != b.UpstreamID {
			return a.UpstreamID < b.UpstreamID
		}
		if a.Model != b.Model {
			return a.Model < b.Model
		}
		return a.Message < b.Message
	})
	return out
}

func (s *service) ListUpstreamErrors(
	ctx context.Context,
	req *connect.Request[adminv1.ListUpstreamErrorsRequest],
) (*connect.Response[adminv1.ListUpstreamErrorsResponse], error) {
	st := s.usageStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: usage face not wired"))
	}
	offset := int64(req.Msg.GetOffset())
	if offset < 0 {
		return nil, connect.NewError(connect.CodeInvalidArgument,
			errors.New("offset must be >= 0"))
	}
	limit := int64(req.Msg.GetLimit())
	if limit <= 0 {
		limit = upstreamErrorLimitDefault
	}
	if limit > upstreamErrorLimitMax {
		limit = upstreamErrorLimitMax
	}
	statusFilter := int64(req.Msg.GetUpstreamStatus())
	if statusFilter < 0 {
		return nil, connect.NewError(connect.CodeInvalidArgument,
			errors.New("upstream_status must be >= 0"))
	}
	since := windowSinceMs(req.Msg.GetWindow())
	// 0 = all groups: total/by_status cover the whole window, pagination is
	// applied only after aggregation.
	rows, err := st.ListUpstreamErrorGroups(ctx, since, 0)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	all := mergeUpstreamErrorRows(rows)

	statusCounts := map[int64]int64{}
	for _, r := range all {
		statusCounts[r.UpstreamStatus] += r.Count
	}
	byStatus := make([]*adminv1.UpstreamErrorStatusTotal, 0, len(statusCounts))
	for status, count := range statusCounts {
		byStatus = append(byStatus, &adminv1.UpstreamErrorStatusTotal{
			UpstreamStatus: int32(status), Count: count,
		})
	}
	sort.Slice(byStatus, func(i, j int) bool {
		if byStatus[i].Count != byStatus[j].Count {
			return byStatus[i].Count > byStatus[j].Count
		}
		return byStatus[i].UpstreamStatus < byStatus[j].UpstreamStatus
	})

	// total 与分页都作用在筛选后的列表上；上面的 by_status 仍统计整个
	// 时间窗的全部错误（不因筛选或分页变化）。
	paged := all
	if statusFilter != 0 {
		paged = make([]store.UpstreamErrorGroupRow, 0, len(all))
		for _, r := range all {
			if r.UpstreamStatus == statusFilter {
				paged = append(paged, r)
			}
		}
	}
	total := int64(len(paged))

	start := int(offset)
	if start > len(paged) {
		start = len(paged)
	}
	end := start + int(limit)
	if end > len(paged) {
		end = len(paged)
	}
	groups := []*adminv1.UpstreamErrorGroup{}
	for _, r := range paged[start:end] {
		groups = append(groups, &adminv1.UpstreamErrorGroup{
			UpstreamId: r.UpstreamID, Model: r.Model,
			UpstreamStatus: int32(r.UpstreamStatus), Message: r.Message,
			Count: r.Count, FirstTs: r.FirstTs, LastTs: r.LastTs,
		})
	}
	return connect.NewResponse(&adminv1.ListUpstreamErrorsResponse{
		Groups: groups, Total: total, ByStatus: byStatus,
	}), nil
}
