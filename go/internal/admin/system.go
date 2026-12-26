package admin

// system.go — the system face of AdminService (收尾单):
// GetSystemStatus / RestartSystem / ListConfig / SetConfig / TailLog.
//
// Semantics follow the TS system surface:
//   - lib/admin/service/system.ts — RPC shapes (restart: accept first,
//     exit after 500ms; setConfig: ok/message bodies, never Connect
//     errors for bad keys).
//   - lib/admin/config.ts — the 16 user-facing settings (labels,
//     descriptions, units, bounds, secret masking), configItems
//     (env > DB > default resolution, overrideValue), setConfigValue
//     (stream-limit cap note, env-fixed note, USAGE_RETENTION_DAYS
//     prune), pendingRestart.
//   - lib/system/config.ts — groupOf 的本机部分：gateway/平台固定组
//     只认网关自有前缀；BENEFITS_* 的旧 benefits 固定组与各插件
//     configGroups 前缀规则（QODER_ 等）已搬到 plugin_id 归属判定
//     （见 configPluginIDOf 一处实现，判据读 plugin 表登记态）。
//   - lib/admin/log.ts — tailLog (auth.log tail, 4MB read cap, 2000
//     line cap, case-insensitive substring filter).
//
// The Go config package only carries host/port/loglevel today; the
// settings table below is the admin face's own registry (TS keeps the
// same split: lib/system/config.ts is the registry, the snapshot is
// built from asked-for settings). Values resolve env > DB override >
// fallback on every read — the TS process caches at startup and a
// SetConfig reloads hot keys; Go reads live, so resolved values never
// disagree with the database. pendingRestart mirrors TS: a DB row
// whose value differs from the value seen at process start (the Go
// service records its startup view on first use).

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
	"agentfacade/internal/webaccess"
)

// configStore is the store face the system RPCs forward to.
type systemStore interface {
	ListConfigRows(ctx context.Context) ([]store.ConfigRow, error)
	SetConfigValue(ctx context.Context, key, value string) error
	DeleteConfigValue(ctx context.Context, key string) error
	PruneUsageOlderThan(ctx context.Context, beforeMs int64) (int, error)
	ListAggregateModels(ctx context.Context) ([]store.AggregateModelRow, error)
	ListProviders(ctx context.Context) ([]store.ProviderRow, error)
	// ListPlugins 是 plugin 表登记态读面（与 SetPluginState 同源）：
	// ListConfig 的 plugin_id 过滤只认这一份 state 列。
	ListPlugins(ctx context.Context) ([]store.PluginRow, error)
	// Web tool provider panel state lives in its own table; these are the
	// only faces allowed to read and write enabled/aggregate/order.
	ListWebToolProviders(ctx context.Context) ([]store.WebToolProviderRow, error)
	InsertWebToolProvider(ctx context.Context, id string) (bool, error)
	RemoveWebToolProvider(ctx context.Context, id string) (bool, error)
	SetWebToolProviderStates(ctx context.Context, rows []store.WebToolProviderRow) error
}

func (s *service) systemStoreOf() systemStore {
	st, ok := s.deps.Providers.(systemStore)
	if !ok {
		return nil
	}
	return st
}

// ── the 17 user-facing settings (lib/admin/config.ts) ──

const (
	streamFirstFrameDefaultMs = 300_000
	streamIdleDefaultMs       = 180_000
	streamLimitMaxMs          = 600_000
)

type settingDef struct {
	Key         string
	Type        string // string/number/boolean
	Fallback    string
	Label       string
	Description string
	Hot         bool
	// Secret marks a value the panel may write but never read back. Provider
	// fields carry the flag from their descriptor; a key-name suffix is only
	// the fallback for entries declared here
	Secret bool
	// PluginIDs pins ownership to the declaring plugin(s) for fields projected
	// from a plugin manifest. Empty means ownership resolves from configGroups
	// or the gateway's own prefixes.
	PluginIDs []string
	Unit      string
	Beta      bool
}

// baseUserSettings is USER_FACING in TS order with its labels/descriptions.
// Provider-owned keys are not listed here: the web-tools catalog projects them
var baseUserSettings = []settingDef{
	{Key: "REQUIRE_API_KEY", Type: "boolean", Fallback: "false", Label: "是否开启 API KEY 验证", Description: "开启后，调用网关的 agent 必须带 API KEY；关闭则任何请求都放行", Hot: true},
	{Key: "ADMIN_CORS_ORIGINS", Type: "string", Fallback: "", Label: "允许的跨域来源", Description: "允许跨域访问管理接口的来源，逗号分隔。空表示不允许（面板和网关同源）", Hot: true},
	{Key: "USAGE_RETENTION_DAYS", Type: "number", Fallback: "30", Label: "用量保留天数", Description: "用量记录保留多少天", Hot: true},
	{Key: "ROUTER_FIRST_FRAME_MS", Type: "number", Fallback: "300000", Label: "等首字时限", Description: "等不到第一个字就把同一请求重发给同一个上游（秒）；这是等首字的上限", Hot: true},
	{Key: "ROUTER_STREAM_IDLE_MS", Type: "number", Fallback: "180000", Label: "多久算静默", Description: "正文或 thinking 停这么久就算静默（秒）；之后见下面三项", Hot: true},
	{Key: "ROUTER_RETRY_BUDGET_MS", Type: "number", Fallback: "180000", Label: "重试总时限", Description: "一次请求的重试总时限（秒）"},
	{Key: "ROUTER_IDLE_ERROR_RETRYABLE", Type: "boolean", Fallback: "false", Label: "静默时报可重试", Description: "静默改报可重试超时，让客户端整回合重发"},
	{Key: "ROUTER_IDLE_FINISH_TOOL_ARGS", Type: "boolean", Fallback: "false", Label: "静默时补收尾帧", Description: "静默超时但工具参数已收全时，补收尾帧当成功（不再报错）"},
	{Key: "PERIODIC_ENABLED", Type: "boolean", Fallback: "true", Label: "后台定时任务", Description: "后台定时任务总开关。关闭后不换令牌、不签到、不扫余额"},
	{Key: "HEALTH_CACHE_MS", Type: "number", Fallback: "300000", Label: "快照刷新间隔", Description: "额度与状态快照多久刷新（秒）"},
	{Key: "BENEFITS_DISABLED", Type: "boolean", Fallback: "false", Label: "关闭签到与领奖", Description: "关闭每日签到与领奖。关闭后积分不会自动到账", Hot: true},
	{Key: "BENEFITS_INTERVAL_MS", Type: "number", Fallback: "3600000", Label: "签到间隔", Description: "签到任务多久跑一次（秒）"},
	{Key: "UPSTREAM_BREAKER_ENABLED", Type: "boolean", Fallback: "false", Label: "上游级熔断", Description: "开着时某个上游连续失败几次就暂时不往它发请求，到点放一个探测进去"},
	{Key: "SESSION_HEADER", Type: "string", Fallback: "", Label: "自定义会话头", Description: "balance 策略的自定义会话头名（可逗号分隔多个，按顺序试）。它是追加在内置头之后，不会覆盖内置头。空表示不用", Hot: true},
	{Key: "RESPONSES_HISTORY_CACHE_ENABLED", Type: "boolean", Fallback: "false", Label: "Responses 续接缓存", Description: "开启后缓存 Responses 对话历史：跨方言续接会展开完整历史，跨账号或平台时从原上游拉回历史再展开；关闭时只透传 Responses 到 Responses 的 previous_response_id 并记录会话归属", Hot: true, Beta: true},
	{Key: "WEB_TOOLS_FETCH_PROVIDERS", Type: "string", Fallback: "", Label: "Web 抓取源", Description: "启用哪些抓取源，逗号分隔。空表示默认使用内置 http 抓取", Hot: true},
	{Key: "WEB_TOOLS_SEARCH_TIMEOUT_MS", Type: "number", Fallback: "30000", Label: "Web 搜索超时", Description: "单次搜索请求的超时时间（毫秒）", Hot: true},
	{Key: "WEB_TOOLS_MODEL_SEARCH_TIMEOUT_MS", Type: "number", Fallback: "120000", Label: "Web 模型搜索超时", Description: "模型内搜索（OpenAI、Gemini、xAI、Mistral）单次请求的超时时间（毫秒），不受普通搜索超时限制", Hot: true},
	{Key: "WEB_TOOLS_FETCH_TIMEOUT_MS", Type: "number", Fallback: "30000", Label: "Web 抓取超时", Description: "单次抓取请求的超时时间（毫秒）", Hot: true},
	{Key: "WEB_TOOLS_MAX_RESULTS", Type: "number", Fallback: "5", Label: "Web 搜索最大结果数", Description: "每次搜索默认返回的结果条数", Hot: true},
	{Key: "WEB_TOOLS_FETCH_MAX_BYTES", Type: "number", Fallback: "5242880", Label: "Web 抓取最大字节数", Description: "单次抓取响应允许的最大字节数", Hot: true},
	{Key: "WEB_TOOLS_SEARXNG_URL", Type: "string", Fallback: "", Label: "SearXNG 地址", Description: "自建 SearXNG 的基础地址", Hot: true},
	{Key: "WEB_TOOLS_OLLAMA_URL", Type: "string", Fallback: "", Label: "Ollama 地址", Description: "自建 Ollama 的基础地址", Hot: true},
}

// webToolsCompatSettings keeps the one legacy slot old installs and the panel
// still carry although no provider reads it: DuckDuckGo's HTML endpoint needs
// no credential, so the slot stays writable only so that a previously stored
// value does not turn into an unknown configuration item
var webToolsCompatSettings = []settingDef{
	{Key: "WEB_TOOLS_DUCKDUCKGO_API_KEY", Type: "string", Fallback: "", Label: "DuckDuckGo API KEY", Description: "DuckDuckGo 搜索服务的 API KEY（只写不读）", Hot: true},
}

// withWebToolsCatalog folds every search provider's declared ConfigField into
// the setting list, so the panel renders the provider catalog instead of a
// table kept in step by hand. The descriptor's own flags travel unchanged:
// whether a field is write-only is the provider's decision, not a guess from
// the key's spelling. A key already declared in base wins, which keeps the
// SearXNG and Ollama address entries exactly as they are
func withWebToolsCatalog(base []settingDef, descriptors []webaccess.ProviderDescriptor) []settingDef {
	out := make([]settingDef, 0, len(base)+len(webToolsCompatSettings)+2*len(descriptors))
	out = append(out, base...)
	out = append(out, webToolsCompatSettings...)
	known := map[string]bool{}
	for _, def := range out {
		known[def.Key] = true
	}
	for _, descriptor := range descriptors {
		for _, field := range descriptor.Config {
			if field.Key == "" || known[field.Key] {
				continue
			}
			known[field.Key] = true
			out = append(out, settingDef{
				Key:         field.Key,
				Type:        string(field.Type),
				Fallback:    field.Fallback,
				Label:       field.Label,
				Description: field.Description,
				Hot:         true,
				Secret:      field.Secret,
			})
		}
	}
	return out
}

// userSettings is the panel's setting list: the base entries plus what the
// web-tools provider catalog declares. SetConfig accepts exactly these keys, so
// a provider that declares a new field needs no edit here
var userSettings = withWebToolsCatalog(baseUserSettings, webaccess.SearchProviderDescriptors())

var userSettingByKey = func() map[string]settingDef {
	m := map[string]settingDef{}
	for _, d := range userSettings {
		m[d.Key] = d
	}
	return m
}()

// millisecondUnits are the panel's declared-ms keys (TS UNITS).
var millisecondUnits = map[string]bool{
	"ROUTER_FIRST_FRAME_MS": true, "ROUTER_STREAM_IDLE_MS": true,
	"ROUTER_RETRY_BUDGET_MS": true, "HEALTH_CACHE_MS": true,
	"BENEFITS_INTERVAL_MS":        true,
	"WEB_TOOLS_SEARCH_TIMEOUT_MS": true, "WEB_TOOLS_MODEL_SEARCH_TIMEOUT_MS": true, "WEB_TOOLS_FETCH_TIMEOUT_MS": true,
}

func isStreamLimitKey(key string) bool {
	return key == "ROUTER_FIRST_FRAME_MS" || key == "ROUTER_STREAM_IDLE_MS"
}

func isSecretKey(key string) bool {
	if key == "REQUIRE_API_KEY" {
		return false
	}
	for _, suffix := range []string{"_KEY", "_PASSWORD", "_SECRET", "_TOKEN"} {
		if strings.HasSuffix(key, suffix) {
			return true
		}
	}
	return false
}

// groupOfKey 是平台固定组判定（TS groupOf 的本机部分）：只认网关自有
// 前缀 → gateway，其余 → general（含归插件的项：它们的组落点不进
// 固定组，由 plugin_id 分流；回项时 group 留空，见 ListConfig）。
// 旧 benefits 固定组已删——BENEFITS_* 不再靠此前缀归组。
func groupOfKey(key string) string {
	switch {
	case strings.HasPrefix(key, "ROUTER_"), strings.HasPrefix(key, "HEALTH_"),
		strings.HasPrefix(key, "REQUIRE_"), strings.HasPrefix(key, "USAGE_"),
		strings.HasPrefix(key, "PERIODIC_"), strings.HasPrefix(key, "RESPONSES_"),
		strings.HasPrefix(key, "WEB_TOOLS_"):
		return "gateway"
	default:
		return "general"
	}
}

// pluginConfigRule is one configGroups declaration projected from a loaded
// plugin manifest. The host no longer keeps its own copy of the prefix table:
// adding or renaming a plugin config group is a manifest edit only.
type pluginConfigRule struct {
	Prefix    string
	Key       string
	PluginIDs []string
}

func pluginConfigRulesOf(lister PluginLister) []pluginConfigRule {
	if lister == nil {
		return nil
	}
	var out []pluginConfigRule
	for _, p := range lister.List() {
		pid := strings.TrimSpace(p.Manifest.ID)
		if pid == "" {
			continue
		}
		for _, raw := range p.Manifest.ConfigGroups {
			var g struct {
				Prefix string `json:"prefix"`
				Key    string `json:"key"`
			}
			if json.Unmarshal(raw, &g) != nil || (g.Prefix == "" && g.Key == "") {
				continue
			}
			idx := -1
			for i := range out {
				if out[i].Prefix == g.Prefix && out[i].Key == g.Key {
					idx = i
					break
				}
			}
			if idx < 0 {
				out = append(out, pluginConfigRule{Prefix: g.Prefix, Key: g.Key, PluginIDs: []string{pid}})
				continue
			}
			dup := false
			for _, id := range out[idx].PluginIDs {
				if id == pid {
					dup = true
					break
				}
			}
			if !dup {
				out[idx].PluginIDs = append(out[idx].PluginIDs, pid)
			}
		}
	}
	return out
}

func configPluginIDsOfRules(rules []pluginConfigRule, key string) ([]string, bool) {
	if strings.HasPrefix(key, "BENEFITS_") {
		return nil, true
	}
	for _, r := range rules {
		if (r.Prefix != "" && strings.HasPrefix(key, r.Prefix)) || (r.Key != "" && key == r.Key) {
			return r.PluginIDs, false
		}
	}
	return nil, false
}

func configPluginIDsOf(lister PluginLister, key string) ([]string, bool) {
	return configPluginIDsOfRules(pluginConfigRulesOf(lister), key)
}

// configPluginIDForRules 在登记态快照上解出 BENEFITS_ 项的归属：
// 第一个「有 benefits 能力且 state=active」的插件。capOf 与 stateOf
// 由调用方从同一登记源喂入（ListConfig 读 plugin 表，口径与
// SetPluginState 同源），本函数只做判定、不碰 IO。
func configPluginIDForRules(needsBenefits bool, capOf func(id string) bool, stateOf func(id string) string, candidates []string) string {
	if !needsBenefits {
		return ""
	}
	for _, id := range candidates {
		if id == "" {
			continue
		}
		if capOf(id) && stateOf(id) == "active" {
			return id
		}
	}
	return ""
}

// startupView records each setting's resolved raw value the first time
// the face reads it (TS startup map), for pendingRestart.
var startupView = struct {
	mu sync.Mutex
	m  map[string]string
}{m: map[string]string{}}

func recordStartup(key, raw string) {
	startupView.mu.Lock()
	defer startupView.mu.Unlock()
	if _, ok := startupView.m[key]; !ok {
		startupView.m[key] = raw
	}
}

// pendingRestartOf mirrors configPendingRestart: any DB override whose
// value differs from the startup view means something changed and has
// not been picked up by a startup-constant reader.
func pendingRestartOf(ctx context.Context, st systemStore) bool {
	rows, err := st.ListConfigRows(ctx)
	if err != nil {
		return false
	}
	startupView.mu.Lock()
	defer startupView.mu.Unlock()
	for _, r := range rows {
		if atStart, ok := startupView.m[r.Key]; ok && atStart != r.Value {
			return true
		}
	}
	return false
}

// resolveSetting is TS resolve(): env > DB > fallback.
func resolveSetting(def settingDef, overrides map[string]string) (raw, source string) {
	if v, ok := os.LookupEnv(def.Key); ok {
		raw, source = v, "environment"
	} else if v, ok := overrides[def.Key]; ok {
		raw, source = v, "database"
	} else {
		raw, source = def.Fallback, "default"
	}
	recordStartup(def.Key, raw)
	return raw, source
}

func parseBoolValue(raw string) (bool, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "1", "true", "yes", "on":
		return true, true
	case "0", "false", "no", "off":
		return false, true
	}
	return false, false
}

// effectiveSettingValue is TS effectiveValue: boolean settings show
// the parsed value (unparseable → fallback).
func effectiveSettingValue(def settingDef, raw string) string {
	if def.Type != "boolean" {
		return raw
	}
	if v, ok := parseBoolValue(raw); ok {
		return strconv.FormatBool(v)
	}
	return def.Fallback
}

func clampStreamLimit(n int64) int64 {
	if n > streamLimitMaxMs {
		return streamLimitMaxMs
	}
	return n
}

func streamLimitWasCapped(n int64) bool { return n > streamLimitMaxMs }

// ── ListConfig ──

// listConfigDefs is the single setting projection shared by ListConfig and the
// web-tool provider config_fields face, so the two answers cannot drift on
// labels, types, fallbacks or secret flags
func (s *service) listConfigDefs() []settingDef {
	defs := make([]settingDef, 0, len(userSettings))
	defs = append(defs, userSettings...)
	// Plugin-declared search fields join the same list with explicit
	// ownership, so the panel renders them under their plugin instead of
	// never seeing them at all
	defs = append(defs, s.pluginSettingDefs()...)
	return defs
}

func (s *service) ListConfig(
	ctx context.Context,
	req *connect.Request[adminv1.ListConfigRequest],
) (*connect.Response[adminv1.ListConfigResponse], error) {
	st := s.systemStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: system face not wired"))
	}
	rows, err := st.ListConfigRows(ctx)
	if err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	overrides := map[string]string{}
	for _, r := range rows {
		overrides[r.Key] = r.Value
	}
	// plugin_id 过滤的登记态快照（派单第 3 条：一处实现、与
	// SetPluginState 同源）：读 plugin 表 state 列。能力面取 Host
	// 的 CapabilitiesOf（导出名归一，BENEFITS 门只认它）；Host 未接线
	// 时能力面为空——BENEFITS_ 项无归属整组不回，声明归属项（如
	// QODER_）仍按表 state 过滤。plugin 表读失败按全 off 处理
	// （归插件项不回、平台项照回），不让读面故障把固定项也吞掉。
	pluginStates := map[string]string{}
	pluginIDs := []string{}
	if prows, perr := st.ListPlugins(ctx); perr == nil {
		for _, pr := range prows {
			pluginStates[pr.ID] = pr.State
			pluginIDs = append(pluginIDs, pr.ID)
		}
	} else {
		slog.Warn("[CONFIG] list plugins for config filter failed; plugin-owned items hidden", "err", perr)
	}
	capOf := func(id string) bool {
		if s.deps.Plugins == nil {
			return false
		}
		for _, c := range s.deps.Plugins.CapabilitiesOf(id) {
			if c == pluginrt.CapBenefits {
				return true
			}
		}
		return false
	}
	benefitsOwner := configPluginIDForRules(true, capOf, func(id string) string { return pluginStates[id] }, pluginIDs)
	configRules := pluginConfigRulesOf(s.deps.Plugins)
	out := &adminv1.ListConfigResponse{Items: []*adminv1.ConfigItem{}, PendingRestart: pendingRestartOf(ctx, st)}
	defs := s.listConfigDefs()
	for _, def := range defs {
		// 归属判定一处（configPluginIDOf）：声明归属项照表 state 过滤；
		// BENEFITS_ 项归当前启用中的 BENEFITS 插件，没有则整组不回。
		// 平台固定项（pluginID 空且非 BENEFITS）照回。过滤条件即验收
		// 变异点：删掉下面这段 → 冷启动全回、停用不消失（①③ 红）。
		ownerIDs, needsBenefits := configPluginIDsOfRules(configRules, def.Key)
		if len(def.PluginIDs) > 0 {
			ownerIDs = def.PluginIDs
			needsBenefits = false
		}
		if needsBenefits {
			if benefitsOwner == "" {
				continue
			}
			ownerIDs = []string{benefitsOwner}
		}
		ownerID := ""
		for _, id := range ownerIDs {
			if pluginStates[id] == "active" {
				ownerID = id
				break
			}
		}
		if len(ownerIDs) > 0 && ownerID == "" {
			continue
		}
		raw, source := resolveSetting(def, overrides)
		secret := def.Secret || isSecretKey(def.Key)
		override := overrides[def.Key]
		hasValue := false
		if _, has := overrides[def.Key]; has {
			hasValue = len(override) > 0
		} else {
			hasValue = len(raw) > 0
		}
		shown := effectiveSettingValue(def, raw)
		if isStreamLimitKey(def.Key) {
			if n, err := strconv.ParseInt(strings.TrimSpace(raw), 10, 64); err == nil && streamLimitWasCapped(n) {
				capped := clampStreamLimit(n)
				slog.Warn("[CONFIG] stream limit capped on read", "key", def.Key, "value", n, "effective", capped)
				shown = itoa(int(capped))
			}
		}
		if secret {
			shown = ""
		}
		group := groupOfKey(def.Key)
		// Plugin-owned items belong to the plugin tab, not a fixed group
		if ownerID != "" {
			group = ""
		}
		item := &adminv1.ConfigItem{
			Key: def.Key, Label: def.Label, Value: shown, Source: source,
			Fallback: def.Fallback, Group: group,
			Description: def.Description, Secret: secret, HasValue: hasValue,
			PluginId: ownerID, Beta: def.Beta,
		}
		switch def.Type {
		case "number":
			item.Kind = adminv1.ConfigKind_CONFIG_KIND_NUMBER
		case "boolean":
			item.Kind = adminv1.ConfigKind_CONFIG_KIND_BOOLEAN
		default:
			item.Kind = adminv1.ConfigKind_CONFIG_KIND_STRING
		}
		if def.Unit == "milliseconds" || (def.Unit == "" && millisecondUnits[def.Key]) {
			item.Unit = adminv1.ConfigUnit_CONFIG_UNIT_MILLISECONDS
		}
		if isStreamLimitKey(def.Key) {
			item.HasMax = true
			item.MaxValue = streamLimitMaxMs
		}
		if !secret {
			item.OverrideValue = override
		}
		out.Items = append(out.Items, item)
	}
	return connect.NewResponse(out), nil
}

// ── SetConfig ──

func (s *service) SetConfig(
	ctx context.Context,
	req *connect.Request[adminv1.SetConfigRequest],
) (*connect.Response[adminv1.SetConfigResponse], error) {
	st := s.systemStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: system face not wired"))
	}
	key := strings.TrimSpace(req.Msg.GetKey())
	if key == "" {
		return connect.NewResponse(&adminv1.SetConfigResponse{
			Ok: false, PendingRestart: pendingRestartOf(ctx, st), Message: "需要提供键名",
		}), nil
	}
	def, known := userSettingByKey[key]
	if !known {
		def, known = s.pluginSettingDefForKey(key)
	}
	if !known {
		return connect.NewResponse(&adminv1.SetConfigResponse{
			Ok: false, PendingRestart: pendingRestartOf(ctx, st),
			Message: fmt.Sprintf("无法识别的配置项：%s", key),
		}), nil
	}
	value := req.Msg.GetValue()
	if req.Msg.GetClear() {
		if err := st.DeleteConfigValue(ctx, key); err != nil {
			return nil, connect.NewError(connect.CodeInternal, err)
		}
		slog.Info("[ADMIN] config cleared", "key", key)
		return connect.NewResponse(&adminv1.SetConfigResponse{
			Ok: true, PendingRestart: pendingRestartOf(ctx, st),
			Message: fmt.Sprintf("已清除 %s 的覆盖值，已生效", key),
		}), nil
	}
	stored := value
	cappedNote := ""
	if isStreamLimitKey(key) {
		if n, err := strconv.ParseFloat(strings.TrimSpace(value), 64); err == nil && streamLimitWasCapped(int64(n)) {
			capped := clampStreamLimit(int64(n))
			stored = itoa(int(capped))
			cappedNote = fmt.Sprintf("上限 %d，填的值已按上限收下（填 %s，存 %s）", streamLimitMaxMs, value, stored)
		}
	}
	if err := st.SetConfigValue(ctx, key, stored); err != nil {
		return nil, connect.NewError(connect.CodeInternal, err)
	}
	// Env-pinned setting: the panel value waits in the DB (TS message).
	if _, pinned := os.LookupEnv(key); pinned {
		msg := fmt.Sprintf("已保存 %s，但这个设置被环境变量固定，当前生效的仍是环境变量的值；环境变量撤销后才会使用这一份。", key)
		if cappedNote != "" {
			msg += fmt.Sprintf("（%s）", cappedNote)
		}
		slog.Info("[ADMIN] config saved (env-pinned)", "key", key)
		return connect.NewResponse(&adminv1.SetConfigResponse{
			Ok: true, PendingRestart: pendingRestartOf(ctx, st),
			Message: msg + "，已生效",
		}), nil
	}
	if key == "USAGE_RETENTION_DAYS" {
		days := def.Fallback
		if n, err := strconv.Atoi(strings.TrimSpace(stored)); err == nil && n > 0 {
			days = itoa(n)
			before := time.Now().AddDate(0, 0, -n).UnixMilli()
			if dropped, err := st.PruneUsageOlderThan(ctx, before); err == nil && dropped > 0 {
				slog.Info("[USAGE] pruned old usage rows", "dropped", dropped, "days", n)
			}
		}
		_ = days
	}
	msg := fmt.Sprintf("已保存 %s", key)
	if cappedNote != "" {
		msg = fmt.Sprintf("已保存 %s：%s", key, cappedNote)
	}
	slog.Info("[ADMIN] config saved", "key", key)
	return connect.NewResponse(&adminv1.SetConfigResponse{
		Ok: true, PendingRestart: pendingRestartOf(ctx, st),
		Message: msg + "，已生效",
	}), nil
}

// ── GetSystemStatus / RestartSystem ──

var processStartTime = time.Now()

// GetSystemStatus mirrors TS getSystemStatus: version, upstreams,
// pendingRestart, uptime, published count, admin-token fact.
// Upstream rows come from the read face the service already has
// (ListUpstreams builds them); published count counts models whose
// computed view is published (TS publishedModels().filter).
func (s *service) GetSystemStatus(
	ctx context.Context,
	req *connect.Request[adminv1.GetSystemStatusRequest],
) (*connect.Response[adminv1.GetSystemStatusResponse], error) {
	st := s.systemStoreOf()
	if st == nil {
		return nil, connect.NewError(connect.CodeUnimplemented, errors.New("admin: system face not wired"))
	}
	var published int32
	if models, err := st.ListAggregateModels(ctx); err == nil {
		// Cheap published test without the full view computation: an
		// enabled model with at least one enabled target pointing at a
		// group that has an enabled account. (Full blocker semantics
		// live in ListPublishedModels; the status counter only needs
		// the publishable shape.)
		providers, _ := st.ListProviders(ctx)
		enabledPlatforms := map[string]bool{}
		for _, p := range providers {
			if p.Enabled {
				enabledPlatforms[p.Platform] = true
			}
		}
		graph := graphOf(models)
		for _, m := range models {
			if !m.Enabled {
				continue
			}
			// Walk effective leaf targets so schedule models count
			// through rules plus fallback and nested models count
			// through their child leaves, never through stored
			// schedule targets routing ignores
			for _, t := range leafTargetsOf(m, graph, map[string]bool{}) {
				if enabledPlatforms[t.Group] {
					published++
					break
				}
			}
		}
	}
	upstreams, err := s.ListUpstreams(ctx, connect.NewRequest(&adminv1.ListUpstreamsRequest{}))
	if err != nil {
		return nil, err
	}
	return connect.NewResponse(&adminv1.GetSystemStatusResponse{
		Version:             serviceVersion(),
		Upstreams:           upstreams.Msg.GetUpstreams(),
		PendingRestart:      pendingRestartOf(ctx, st),
		UptimeSec:           int64(time.Since(processStartTime).Seconds()),
		PublishedModelCount: published,
		AdminTokenSet:       os.Getenv("FACADE_ADMIN_TOKEN") != "" || os.Getenv("ADMIN_TOKEN") != "",
	}), nil
}

// RestartSystem accepts the restart, then exits (TS: setTimeout 500ms
// → process.exit(0); the container's restart policy brings it back).
// In tests and embedded runs the exit is the injected hook when set;
// otherwise os.Exit.
func (s *service) RestartSystem(
	ctx context.Context,
	req *connect.Request[adminv1.RestartSystemRequest],
) (*connect.Response[adminv1.RestartSystemResponse], error) {
	go func() {
		time.Sleep(500 * time.Millisecond)
		slog.Info("[ADMIN] panel requested restart: exiting")
		if s.deps.RestartHook != nil {
			s.deps.RestartHook()
			return
		}
		os.Exit(0)
	}()
	return connect.NewResponse(&adminv1.RestartSystemResponse{
		Accepted: true,
		Message:  "进程正在退出，容器会自动重启。前端稍后重连。",
	}), nil
}

// ── TailLog ──

const (
	tailLogMaxBytes = 4 * 1024 * 1024
	tailLogMaxLines = 2000
)

// TailLog reads the tail of auth.log in the data dir (TS tailLog):
// last 4MB, non-empty lines, case-insensitive substring filter,
// last N lines (default 1, cap 2000). Missing file reads empty.
func (s *service) TailLog(
	ctx context.Context,
	req *connect.Request[adminv1.TailLogRequest],
) (*connect.Response[adminv1.TailLogResponse], error) {
	want := int(req.Msg.GetLines())
	if want <= 0 {
		want = 1
	}
	if want > tailLogMaxLines {
		want = tailLogMaxLines
	}
	filter := strings.ToLower(strings.TrimSpace(req.Msg.GetFilter()))
	lines := []string{}
	path := filepath.Join(s.dataDir(), "auth.log")
	data, err := readTailFile(path, tailLogMaxBytes)
	if err == nil {
		for _, line := range strings.Split(string(data), "\n") {
			if strings.TrimSpace(line) == "" {
				continue
			}
			if filter != "" && !strings.Contains(strings.ToLower(line), filter) {
				continue
			}
			lines = append(lines, line)
		}
	}
	if len(lines) > want {
		lines = lines[len(lines)-want:]
	}
	return connect.NewResponse(&adminv1.TailLogResponse{Lines: lines}), nil
}

func readTailFile(path string, maxBytes int64) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return readTail(f, maxBytes)
}

// readTail returns up to the last maxBytes of an open file. It keeps
// reading until the tail is complete (io.ReadAll over io.LimitReader): a
// single f.Read hands back only what one filesystem call returns and can
// come back short (network filesystems, a file growing under the reader),
// which the previous `f.Read(buf)` silently returned as a truncated tail.
func readTail(f tailSource, maxBytes int64) ([]byte, error) {
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	offset := int64(0)
	if size := info.Size(); size > maxBytes {
		offset = size - maxBytes
	}
	if _, err := f.Seek(offset, io.SeekStart); err != nil {
		return nil, err
	}
	return io.ReadAll(io.LimitReader(f, maxBytes))
}

// tailSource is the file face readTail needs; *os.File satisfies it, and a
// test double can answer short reads to prove the whole tail is collected.
type tailSource interface {
	io.Reader
	io.Seeker
	Stat() (os.FileInfo, error)
}

func (s *service) dataDir() string {
	// Deps carry no data dir today (cmd/server owns it); the auth.log
	// lives next to the DB under FACADE_DATA_DIR, mirroring TS
	// dataFile("auth.log").
	if v := os.Getenv("FACADE_DATA_DIR"); v != "" {
		return v
	}
	if _, err := os.Stat("/data"); err == nil {
		return "/data"
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".agentfacade")
}
