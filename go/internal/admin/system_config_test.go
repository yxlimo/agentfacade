package admin

// system_config_test.go — 设置页签到/插件分组验收（派单 2026-12-15）：
// ① 冷启动全 off 时 ListConfig 不回任何 plugin_id 非空项；
// ② 启用带 BENEFITS 的插件后其名下签到项出现、general/gateway 项不变；
// ③ 停用该插件后其项消失、平台项仍在。
// 插件用假登记（stubLister 同形 + store plugin 表直写行），不依赖真插件文件。

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"connectrpc.com/connect"

	adminv1 "agentfacade/gen/agentfacade/admin/v1"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
	"agentfacade/internal/webaccess"
)

// seedConfigSvc 开库 + 假登记三家：fakebenefits（带 BENEFITS 能力）、
// qoder（声明归属，QODER_ 前缀）、tokenrhythm（无 BENEFITS，作对照）。
// plugin 表行 state 任由用例经 SetPluginState 翻；Host 桩能力面固定。
func seedConfigSvc(t *testing.T) (*service, *store.Store) {
	t.Helper()
	ctx := context.Background()
	st, err := store.Open(t.TempDir())
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if err := st.Migrate(ctx); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	now := time.Now()
	for _, id := range []string{"fakebenefits", "qoder", "tokenrhythm"} {
		if err := st.UpsertPluginRow(ctx, store.PluginRow{
			ID: id, Source: "test:" + id, State: "off", Manifest: "{}", UpdatedAt: now,
		}); err != nil {
			t.Fatalf("登记 %s: %v", id, err)
		}
	}
	plugins := []pluginrt.Plugin{
		{Manifest: pluginrt.Manifest{ID: "fakebenefits", API: "^1"}},
		{Manifest: pluginrt.Manifest{ID: "qoder", API: "^1", ConfigFields: []pluginrt.ConfigFieldManifest{
			{Key: "QODER_LEGACY_RETRY_MS", Label: "排队重试间隔", Type: "number", Fallback: "10000", Unit: "milliseconds"},
			{Key: "QODER_SKIP_QUEUE_WAIT", Label: "排队时不等待", Type: "boolean", Fallback: "false"},
		}}},
		{Manifest: pluginrt.Manifest{ID: "tokenrhythm", API: "^1"}},
	}
	lister := stubLister{
		plugins: plugins,
		caps: map[string][]pluginrt.Capability{
			"fakebenefits": {pluginrt.CapBenefits},
			"qoder":        {pluginrt.CapForward, pluginrt.CapBenefits},
			"tokenrhythm":  {pluginrt.CapQuota},
		},
		active: map[string]bool{},
	}
	svc := &service{deps: Server{Token: "test", Providers: st, Plugins: stubLister{
		plugins: lister.plugins,
		caps:    lister.caps,
		active:  lister.active,
	}}}
	return svc, st
}

func listConfigItems(t *testing.T, svc *service) []*adminv1.ConfigItem {
	t.Helper()
	resp, err := svc.ListConfig(context.Background(), connect.NewRequest(&adminv1.ListConfigRequest{}))
	if err != nil {
		t.Fatalf("ListConfig: %v", err)
	}
	return resp.Msg.GetItems()
}

func configByKey(items []*adminv1.ConfigItem) map[string]*adminv1.ConfigItem {
	m := map[string]*adminv1.ConfigItem{}
	for _, it := range items {
		m[it.GetKey()] = it
	}
	return m
}

func setFakePluginState(t *testing.T, svc *service, id string, active bool) {
	t.Helper()
	st := adminv1.PluginState_PLUGIN_STATE_OFF
	if active {
		st = adminv1.PluginState_PLUGIN_STATE_ACTIVE
	}
	resp, err := svc.SetPluginState(context.Background(), connect.NewRequest(&adminv1.SetPluginStateRequest{
		PluginId: id, State: st,
	}))
	if err != nil {
		t.Fatalf("SetPluginState %s: %v", id, err)
	}
	if !resp.Msg.GetOk() {
		t.Fatalf("SetPluginState %s 应 ok，message=%q", id, resp.Msg.GetMessage())
	}
}

// ① 冷启动全 off：plugin_id 非空项一条不回；BENEFITS_ 与 QODER_ 都不在；
// 平台固定项（general/gateway）照回且 group 不受影响。
func TestListConfigColdStartHidesPluginItems(t *testing.T) {
	svc, _ := seedConfigSvc(t)
	items := listConfigItems(t, svc)
	for _, it := range items {
		if it.GetPluginId() != "" {
			t.Fatalf("冷启动全 off 时不应回 plugin_id 非空项，键 %s plugin_id=%q", it.GetKey(), it.GetPluginId())
		}
	}
	m := configByKey(items)
	for _, k := range []string{"BENEFITS_DISABLED", "BENEFITS_INTERVAL_MS", "QODER_LEGACY_RETRY_MS", "QODER_SKIP_QUEUE_WAIT"} {
		if _, ok := m[k]; ok {
			t.Fatalf("冷启动全 off 时 %s 不应出现", k)
		}
	}
	for _, k := range []string{"REQUIRE_API_KEY", "ROUTER_FIRST_FRAME_MS", "SESSION_HEADER"} {
		it, ok := m[k]
		if !ok {
			t.Fatalf("冷启动时平台固定项 %s 应照回", k)
		}
		if it.GetGroup() != "gateway" && it.GetGroup() != "general" {
			t.Fatalf("%s group 应为 general/gateway，实 %q", k, it.GetGroup())
		}
	}
	if m["REQUIRE_API_KEY"].GetGroup() != "gateway" {
		t.Fatalf("REQUIRE_API_KEY 应在 gateway 组，实 %q", m["REQUIRE_API_KEY"].GetGroup())
	}
}

// ② 启用带 BENEFITS 的 fakebenefits：BENEFITS_* 出现且 plugin_id=fakebenefits、
// group 留空（不回 benefits 固定组）；QODER_ 仍随 qoder 的 off 隐藏；
// 平台项不变（数量与 group 与冷启动一致）。
func TestListConfigBenefitsPluginEnableShowsItems(t *testing.T) {
	svc, _ := seedConfigSvc(t)
	setFakePluginState(t, svc, "fakebenefits", true)

	items := listConfigItems(t, svc)
	m := configByKey(items)
	for _, k := range []string{"BENEFITS_DISABLED", "BENEFITS_INTERVAL_MS"} {
		it, ok := m[k]
		if !ok {
			t.Fatalf("启用 BENEFITS 插件后 %s 应出现", k)
		}
		if it.GetPluginId() != "fakebenefits" {
			t.Fatalf("%s plugin_id 应为 fakebenefits，实 %q", k, it.GetPluginId())
		}
		if it.GetGroup() != "" {
			t.Fatalf("%s group 应留空（不再回 benefits 固定组），实 %q", k, it.GetGroup())
		}
	}
	if _, ok := m["QODER_LEGACY_RETRY_MS"]; ok {
		t.Fatal("qoder 未启用时 QODER_ 项不应出现")
	}
	for _, k := range []string{"REQUIRE_API_KEY", "ROUTER_FIRST_FRAME_MS", "SESSION_HEADER"} {
		it, ok := m[k]
		if !ok {
			t.Fatalf("启用插件后平台固定项 %s 应仍在", k)
		}
		if it.GetPluginId() != "" {
			t.Fatalf("平台固定项 %s plugin_id 应为空，实 %q", k, it.GetPluginId())
		}
	}

	// qoder 启用：QODER_ 项出现且 plugin_id=qoder、group 留空（不再回 qoder 固定组）。
	setFakePluginState(t, svc, "qoder", true)
	m = configByKey(listConfigItems(t, svc))
	for _, k := range []string{"QODER_LEGACY_RETRY_MS", "QODER_SKIP_QUEUE_WAIT"} {
		it, ok := m[k]
		if !ok {
			t.Fatalf("启用 qoder 后 %s 应出现", k)
		}
		if it.GetPluginId() != "qoder" {
			t.Fatalf("%s plugin_id 应为 qoder，实 %q", k, it.GetPluginId())
		}
		if it.GetGroup() != "" {
			t.Fatalf("%s group 应留空（不再回 qoder 固定组），实 %q", k, it.GetGroup())
		}
	}
}

// ③ 停用后：该插件名下项消失（BENEFITS_ 与 QODER_ 各随其主）、平台项仍在。
func TestListConfigPluginDisableHidesItems(t *testing.T) {
	svc, _ := seedConfigSvc(t)
	setFakePluginState(t, svc, "fakebenefits", true)
	setFakePluginState(t, svc, "qoder", true)

	setFakePluginState(t, svc, "fakebenefits", false)
	m := configByKey(listConfigItems(t, svc))
	// qoder 也带 BENEFITS 能力且仍启用：BENEFITS_ 改挂 qoder 名下出现——
	// 归属随当前启用中的 BENEFITS 插件走，不固定跟第一个。故先只钉
	// 「不再挂已停用的 fakebenefits」，消失钉在两家都停用之后（下方）。
	if it, ok := m["BENEFITS_DISABLED"]; !ok || it.GetPluginId() != "qoder" {
		t.Fatalf("fakebenefits 停用、qoder 仍启用带 BENEFITS 时 BENEFITS_DISABLED 应挂 qoder，实 ok=%v plugin=%q", ok, it.GetPluginId())
	}
	if it, ok := m["BENEFITS_INTERVAL_MS"]; !ok || it.GetPluginId() != "qoder" {
		t.Fatalf("BENEFITS_INTERVAL_MS 应挂 qoder，实 ok=%v plugin=%q", ok, it.GetPluginId())
	}
	if _, ok := m["QODER_LEGACY_RETRY_MS"]; !ok {
		t.Fatal("qoder 仍启用时 QODER_ 项应仍在")
	}

	setFakePluginState(t, svc, "qoder", false)
	m = configByKey(listConfigItems(t, svc))
	for _, k := range []string{"BENEFITS_DISABLED", "BENEFITS_INTERVAL_MS", "QODER_LEGACY_RETRY_MS", "QODER_SKIP_QUEUE_WAIT"} {
		if _, ok := m[k]; ok {
			t.Fatalf("两家都停用后 %s 不应出现", k)
		}
	}
	for _, k := range []string{"REQUIRE_API_KEY", "ROUTER_FIRST_FRAME_MS"} {
		if _, ok := m[k]; !ok {
			t.Fatalf("全部停用后平台固定项 %s 应仍在", k)
		}
	}
}

// web-tools 的 provider 目录是 gateway 组的唯一来源：目录声明的每个配置字段
// 都必须出现在 ListConfig，字段内容取自目录本身，密钥项只写不读，而且并表不
// 制造重名项。目录来自内置清单，所以清单新增字段不需要改设置表。
func TestListConfigProjectsWebToolsCatalog(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	if err := CleanupLegacyBuiltinWebTools(ctx, st); err != nil {
		t.Fatalf("CleanupLegacyBuiltinWebTools: %v", err)
	}
	items := listConfigItems(t, svc)
	byKey := configByKey(items)

	descriptors := webaccess.SearchProviderDescriptors()
	if len(descriptors) < 5 {
		t.Fatalf("provider 目录只有 %d 家，投影用例失去意义", len(descriptors))
	}
	// 老键名仍然写在表里，目录并入时不能把它们顶掉或改写
	base := map[string]settingDef{}
	for _, def := range baseUserSettings {
		base[def.Key] = def
	}
	owner := map[string]string{}
	projected := 0
	for _, d := range descriptors {
		for _, field := range d.Config {
			if first, dup := owner[field.Key]; dup {
				t.Fatalf("键 %s 同时出现在 %s 与 %s 的配置里", field.Key, first, d.ID)
			}
			owner[field.Key] = d.ID
			item, ok := byKey[field.Key]
			if !ok {
				t.Fatalf("provider %s 声明的 %s 未出现在 ListConfig", d.ID, field.Key)
			}
			if item.GetPluginId() != "" || item.GetGroup() != "gateway" {
				t.Fatalf("%s plugin/group = %q/%q", field.Key, item.GetPluginId(), item.GetGroup())
			}
			if item.GetSecret() != (field.Secret || isSecretKey(field.Key)) {
				t.Fatalf("%s secret = %v, want %v", field.Key, item.GetSecret(), field.Secret)
			}
			if def, has := base[field.Key]; has {
				if item.GetLabel() != def.Label || item.GetFallback() != def.Fallback {
					t.Fatalf("%s 被目录顶替：label/fallback = %q/%q, 表里是 %q/%q", field.Key,
						item.GetLabel(), item.GetFallback(), def.Label, def.Fallback)
				}
				continue
			}
			projected++
			if item.GetLabel() != field.Label || item.GetDescription() != field.Description || item.GetFallback() != field.Fallback {
				t.Fatalf("%s 未按目录投影：label=%q desc=%q fallback=%q", field.Key,
					item.GetLabel(), item.GetDescription(), item.GetFallback())
			}
			if want := configKindOf(field.Type); item.GetKind() != want {
				t.Fatalf("%s kind = %v, want %v", field.Key, item.GetKind(), want)
			}
		}
	}
	if projected == 0 {
		t.Fatal("没有任何字段是目录投影进表的，用例失去意义")
	}
	// 兼容槽位：老装机的 DuckDuckGo 密钥不因目录重写变成未知项
	ddg, ok := byKey["WEB_TOOLS_DUCKDUCKGO_API_KEY"]
	if !ok {
		t.Fatal("WEB_TOOLS_DUCKDUCKGO_API_KEY 兼容槽位丢了")
	}
	if ddg.GetPluginId() != "" || ddg.GetGroup() != "gateway" || !ddg.GetSecret() {
		t.Fatalf("duckduckgo 兼容槽位 = %+v", ddg)
	}
	// 并表不制造重名项
	seen := map[string]int{}
	for _, item := range items {
		seen[item.GetKey()]++
	}
	for key, n := range seen {
		if n > 1 {
			t.Fatalf("ListConfig 里 %s 出现 %d 次", key, n)
		}
	}
}

func configKindOf(t webaccess.ConfigFieldType) adminv1.ConfigKind {
	switch string(t) {
	case string(webaccess.ConfigFieldNumber):
		return adminv1.ConfigKind_CONFIG_KIND_NUMBER
	case string(webaccess.ConfigFieldBoolean):
		return adminv1.ConfigKind_CONFIG_KIND_BOOLEAN
	default:
		return adminv1.ConfigKind_CONFIG_KIND_STRING
	}
}

// 目录里的密钥标记必须原样带进设置表：provider 声明的密钥键不一定长成 *_API_KEY，
// 靠键名猜会把只写不读的项变成能回显值的项；老键名也不能被目录顶掉。
func TestWithWebToolsCatalogKeepsDescriptorFields(t *testing.T) {
	folded := withWebToolsCatalog(baseUserSettings, []webaccess.ProviderDescriptor{{
		ID:    "synth",
		Label: "Synth",
		Config: []webaccess.ConfigField{
			{Key: "WEB_TOOLS_SYNTH_MATERIAL", Label: "Synth 材料", Type: webaccess.ConfigFieldString, Secret: true, Description: "只写不读"},
			{Key: "WEB_TOOLS_SYNTH_LIMIT", Label: "Synth 上限", Type: webaccess.ConfigFieldNumber, Fallback: "3"},
			{Key: "WEB_TOOLS_SEARXNG_URL", Label: "不该顶掉老项", Type: webaccess.ConfigFieldString},
		},
	}})
	byKey := map[string]settingDef{}
	dup := map[string]int{}
	for _, def := range folded {
		byKey[def.Key] = def
		dup[def.Key]++
	}
	for key, n := range dup {
		if n > 1 {
			t.Fatalf("投影后 %s 出现 %d 次", key, n)
		}
	}
	material, ok := byKey["WEB_TOOLS_SYNTH_MATERIAL"]
	if !ok {
		t.Fatal("目录声明的字段没有并入设置表")
	}
	if !material.Secret || material.Type != "string" || material.Label != "Synth 材料" || material.Description != "只写不读" {
		t.Fatalf("密钥字段投影 = %+v", material)
	}
	if limit := byKey["WEB_TOOLS_SYNTH_LIMIT"]; limit.Type != "number" || limit.Fallback != "3" {
		t.Fatalf("数字字段投影 = %+v", limit)
	}
	if searx := byKey["WEB_TOOLS_SEARXNG_URL"]; searx.Label != "SearXNG 地址" {
		t.Fatalf("目录把老键名顶成了 %q", searx.Label)
	}
}

// A catalog field whose key does not end in _API_KEY but whose descriptor
// marks it secret must stay write-only at the ListConfig layer too: the
// stored value reports HasValue without ever echoing the value itself
func TestListConfigNonAPIKeySecretFieldIsWriteOnly(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	if err := CleanupLegacyBuiltinWebTools(ctx, st); err != nil {
		t.Fatalf("CleanupLegacyBuiltinWebTools: %v", err)
	}
	origSettings, origByKey := userSettings, userSettingByKey
	t.Cleanup(func() {
		userSettings = origSettings
		userSettingByKey = origByKey
	})
	userSettings = withWebToolsCatalog(baseUserSettings, []webaccess.ProviderDescriptor{{
		ID:    "synth",
		Label: "Synth",
		Config: []webaccess.ConfigField{
			{Key: "WEB_TOOLS_SYNTH_MATERIAL", Label: "Synth 材料", Type: webaccess.ConfigFieldString, Secret: true, Description: "只写不读"},
		},
	}})
	userSettingByKey = map[string]settingDef{}
	for _, def := range userSettings {
		userSettingByKey[def.Key] = def
	}
	const secret = "synth-material-secret-value" // privacy:allow — synthetic test fixture
	if err := st.SetConfigValue(ctx, "WEB_TOOLS_SYNTH_MATERIAL", secret); err != nil {
		t.Fatalf("SetConfigValue: %v", err)
	}
	item := configByKey(listConfigItems(t, svc))["WEB_TOOLS_SYNTH_MATERIAL"]
	if item == nil {
		t.Fatal("目录声明的非 _API_KEY 密钥字段未出现在 ListConfig")
	}
	if !item.GetSecret() || !item.GetHasValue() || item.GetValue() != "" || item.GetOverrideValue() != "" {
		t.Fatalf("非 _API_KEY 密钥字段在 ListConfig 回显了值：%+v", item)
	}
	if item.GetPluginId() != "" || item.GetGroup() != "gateway" {
		t.Fatalf("非 _API_KEY 密钥字段 plugin/group = %q/%q", item.GetPluginId(), item.GetGroup())
	}
	raw, err := json.Marshal(listConfigItems(t, svc))
	if err != nil {
		t.Fatalf("marshal ListConfig items: %v", err)
	}
	if strings.Contains(string(raw), secret) {
		t.Fatal("ListConfig wire data contains secret")
	}
}

// The model-search timeout is a gateway-owned web-tools setting: it must
// project into ListConfig with the web-tools plugin id, the gateway group
// and the 120000 millisecond default, and accept writes like every other
// declared key
func TestListConfigProjectsModelSearchTimeout(t *testing.T) {
	svc, st := seedModelsURLService(t)
	ctx := context.Background()
	if err := CleanupLegacyBuiltinWebTools(ctx, st); err != nil {
		t.Fatalf("CleanupLegacyBuiltinWebTools: %v", err)
	}
	const key = "WEB_TOOLS_MODEL_SEARCH_TIMEOUT_MS"
	item := configByKey(listConfigItems(t, svc))[key]
	if item == nil {
		t.Fatalf("ListConfig 里没有 %s", key)
	}
	if item.GetPluginId() != "" || item.GetGroup() != "gateway" {
		t.Fatalf("%s plugin/group = %q/%q, want web-tools/gateway", key, item.GetPluginId(), item.GetGroup())
	}
	if item.GetFallback() != "120000" || item.GetValue() != "120000" {
		t.Fatalf("%s fallback/value = %q/%q, want 120000", key, item.GetFallback(), item.GetValue())
	}
	if item.GetKind() != adminv1.ConfigKind_CONFIG_KIND_NUMBER || item.GetSecret() {
		t.Fatalf("%s kind/secret = %v/%v, want number/false", key, item.GetKind(), item.GetSecret())
	}
	resp, err := svc.SetConfig(ctx, connect.NewRequest(&adminv1.SetConfigRequest{Key: key, Value: "45000"}))
	if err != nil || !resp.Msg.GetOk() {
		t.Fatalf("SetConfig %s: resp=%+v err=%v", key, resp.Msg, err)
	}
	item = configByKey(listConfigItems(t, svc))[key]
	if item.GetValue() != "45000" {
		t.Fatalf("%s 写入后 value = %q, want 45000", key, item.GetValue())
	}
}
