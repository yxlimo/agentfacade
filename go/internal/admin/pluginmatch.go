package admin

// pluginmatch.go — platform ⇄ plugin 双向匹配的唯一实现（设计账本
// 2026-12-15-plugin-enable-decisions.md §2.1、§4.1）：
//
// matchPlatformPlugins(row) → []string 是判定「一行平台挂哪些插件」的唯一
// 函数。加载/启用侧（倒挂补写 plugin_ids）与建行侧（AddPlatform 落行后
// 自动填）共用它，判定结果落盘进 platform.plugin_ids JSON 数组列。
//
// 判据按面分（沿用 TS quotaPluginOfAccount 的地址认领精神，但落盘）：
//
//	① QUOTA 面只认地址：行 base_url 对上 quota.baseUrls 之一
//	   （sameQuotaBase，见 baseURLMatches）。kind（推理方言）不参与——额度与
//	   推理无关（2026-12-15 拍板）：kind=responses / anthropic 的行地址命中
//	   时同样挂 quota 插件。插件注册平台行 base_url 为空，地址匹配不命中。
//	② FORWARD（dialect）面认 kind + 地址：行 kind 命中插件 manifest.kind，
//	   且行 base_url 对上 defaultBaseUrl，或行本身是该插件的预置行
//	   （preset id 表命中）。
//
// 地址条件删掉、用例②须变红（变异点在 platformMatchesPlugin 的地址腿）。
//
// 能力面由 Host 的 CapabilitiesOf 归一（导出名 → CapForward/CapQuota），
// 本文件不另行判面。插件未登记在 Host（编译失败的插件仍在 Host.List 里、
// State=failed，manifest 字段可读）时同样参与匹配——匹配写的是关系落盘，
// 不是启停裁决；UsePlugin 的 StateOff 拒绝读登记态不变（派单第 6 条）。

import (
	"context"
	"fmt"
	"slices"
	"strings"

	"agentfacade/internal/pipeline"
	"agentfacade/internal/pluginrt"
	"agentfacade/internal/store"
)

// matchPlatformPlugins 返回一行平台匹配到的插件 id（按插件表顺序即
// Host.List 的 id 序）。row 只读 kind/base_url/id 三格。
func matchPlatformPlugins(lister PluginLister, row store.PlatformRow) []string {
	out := []string{}
	if lister == nil {
		return out
	}
	for _, pl := range lister.List() {
		id := pl.Manifest.ID
		if id == "" {
			continue
		}
		// 只认 ACTIVE：冷启动全 off 时 plugin_ids 全空（验收①），启用
		// 后才由倒挂/建行自动填补（验收②④）。登记态读 Host
		// PluginStateOf，与 UsePlugin 的 StateOff 拒绝同一来源。
		if st, ok := lister.PluginStateOf(id); !ok || st != pluginrt.StateActive {
			continue
		}
		var caps []pluginrt.Capability
		if c := lister.CapabilitiesOf(id); c != nil {
			caps = c
		}
		if platformMatchesPlugin(row, pl.Manifest, caps) {
			out = append(out, id)
		}
	}
	return out
}

// pluginMatch is the single matching predicate shared by the load-side
// backfill and the create-side auto-fill. Static-by-face: caps is the
// plugin's normalized capability set (from CapabilitiesOf).
func platformMatchesPlugin(row store.PlatformRow, m pluginrt.Manifest, caps []pluginrt.Capability) bool {
	// Owner rows match unconditionally on capability: a plugin that
	// only declares platforms[] (no forward or quota hook) still owns
	// the rows created from its entries, so the owner id always lands
	// in plugin_ids. The ACTIVE gate in matchPlatformPlugins still
	// applies, and backfill keeps the owner for OFF plugins separately
	if row.PluginID != "" && row.PluginID == m.ID {
		return true
	}
	hasForward, hasQuota := false, false
	for _, c := range caps {
		switch c {
		case pluginrt.CapForward:
			hasForward = true
		case pluginrt.CapQuota:
			hasQuota = true
		}
	}
	// QUOTA 面：只认地址命中 quota.baseUrls，kind（推理方言）不参与。
	if hasQuota && m.Quota != nil {
		for _, base := range m.Quota.BaseURLs {
			if baseURLMatches(row.BaseURL, base) {
				return true
			}
		}
	}
	// FORWARD 面：行 kind 命中某 platforms[] 条目且行地址命中该条目的
	// defaultBaseUrl；插件预置行 id 命中同样认领
	if hasForward {
		if row.RouteAddress == m.ID {
			return true
		}
		if entry, ok := m.PlatformEntryForKind(row.Kind); ok {
			base := row.BaseURL
			if res, err := store.ResolvePlatformProtocol(row, ""); err == nil && res.BaseURL != "" {
				base = res.BaseURL
			}
			if entry.DefaultBaseURL != "" && baseURLMatches(base, entry.DefaultBaseURL) {
				return true
			}
		}
	}
	return false
}

// baseURLMatches mirrors TS servingPlugin's sameQuotaBase
// (quota-plugin-registry.ts): an exact URL comparison after normalizing
// origin + trailing-slash-stripped pathname; a non-URL value falls back
// to verbatim string equality. This is the one address comparison for
// both faces — no prefix matching, no host-only matching.
func baseURLMatches(rowBase, declared string) bool {
	return pipeline.BaseURLMatches(rowBase, declared)
}

// backfillPlatformPluginIDs 是写时机②（倒挂）：插件加载/启用时扫一遍
// 现有 platform 行，对每行跑 matchPlatformPlugins、把命中的插件 id 补进
// plugin_ids（ClaimPlatformPlugin 的数组追加语义，已有不重复）。
func backfillPlatformPluginIDs(ctx context.Context, st pluginStore, lister PluginLister) error {
	if st == nil || lister == nil {
		return nil
	}
	rows, err := st.ListPlatforms(ctx)
	if err != nil {
		return err
	}
	for _, row := range rows {
		matched := canonicalPluginIDs(lister, matchPlatformPlugins(lister, row))
		ownerID := canonicalPluginID(lister, strings.TrimSpace(row.PluginID))
		if ownerID != "" {
			// A plugin-registered row belongs to its owner structurally,
			// even when the plugin is OFF. Keep its owner id attached so
			// plugin_ids never collapses to [] (which the panel reads as
			// a user-created row and never hides); the OFF plugin's
			// state hides the row instead.
			ids := matched
			if !slices.Contains(ids, ownerID) {
				ids = append(append([]string{}, ids...), ownerID)
			}
			if !sameStringList(row.PluginIDs, ids) {
				if err := st.SetPlatformPluginIDs(ctx, row.RouteAddress, ids); err != nil {
					return fmt.Errorf("admin: reconcile platform %s plugins: %w", row.RouteAddress, err)
				}
			}
			continue
		}
		// Retired plugin ids from an older build are rewritten to the
		// current manifest id so disabled merged plugins cannot slip past
		// the plugin-state filter as unknown ids
		ids := canonicalPluginIDs(lister, row.PluginIDs)
		for _, pid := range matched {
			if !slices.Contains(ids, pid) {
				ids = append(ids, pid)
			}
		}
		if !sameStringList(row.PluginIDs, ids) {
			if err := st.SetPlatformPluginIDs(ctx, row.RouteAddress, ids); err != nil {
				return fmt.Errorf("admin: reconcile platform %s plugins: %w", row.RouteAddress, err)
			}
		}
	}
	return nil
}

// pluginOwnsPlatformID reports whether a platform id is a plugin-declared
// platform (any loaded manifest id owns the row id). This replaces the old
// hardcoded preset-id table: a plugin from git or a local directory owns the
// platform row named after its manifest id.
func pluginOwnsPlatformID(lister PluginLister, id string) bool {
	if lister == nil || id == "" {
		return false
	}
	for _, p := range lister.List() {
		if p.Manifest.ID == id {
			return true
		}
	}
	return false
}

// sameStringList is the plugin_ids comparison (order matters): the shared
// slices.Equal, kept as a name because the reconcile paths and their tests
// read it.
func sameStringList(a, b []string) bool { return slices.Equal(a, b) }

// claimIfMissing appends pid to the row's plugin_ids when absent
// (ClaimPlatformPlugin is already idempotent; the pre-check just skips
// the redundant write on the common no-op path).
func claimIfMissing(ctx context.Context, st pluginStore, row store.PlatformRow, pid string) error {
	if slices.Contains(row.PluginIDs, pid) {
		return nil
	}
	if err := st.ClaimPlatformPlugin(ctx, row.RouteAddress, pid); err != nil {
		return fmt.Errorf("admin: match platform %s plugin %s: %w", row.RouteAddress, pid, err)
	}
	return nil
}

// BackfillPlatformPluginIDs is the exported face for the startup
// assembly (cmd/server): after plugins are enabled/seeded, sweep every
// platform row through matchPlatformPlugins so pre-existing rows gain
// the inverse links the array migration cannot know about.
func BackfillPlatformPluginIDs(ctx context.Context, st PluginStore, lister PluginLister) error {
	return backfillPlatformPluginIDs(ctx, st, lister)
}
