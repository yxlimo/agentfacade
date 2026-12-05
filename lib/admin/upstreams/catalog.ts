// lib/admin/upstreams/catalog.ts — 模型目录。
//
// 目录本身是平台的 kind 说的；这里只把它按平台分组交出去，并转发
// WorkBuddy 那份按区域存的目录（住在 lib/workbuddy/models.ts）。

import { listProviders } from "../../platform/providers.ts";
import { platformOfAny } from "../../platform/platforms.ts";
import { kindOf } from "../../upstream/provider-kinds.ts";
import { regionOf } from "../../workbuddy/auth.ts";
import { setWorkbuddyModelList, workbuddyModelList, type WorkBuddyModel } from "../../workbuddy/models.ts";
import type { CatalogGroup } from "../../router/catalog.ts";
// The kinds register themselves; importing the file is what makes them known.
import "../../kinds/index.ts";
/* ------------------------------------------------------------------ *
 * 模型目录
 * ------------------------------------------------------------------ */

/**
 * WorkBuddy 的模型目录。
 *
 * 上游自己发布的目录才是准的（它不发客户端版本就换模型），快照只是兜底。
 * 目录住在 lib/workbuddy/models.ts —— 刷新它的东西也住在那里，注册表与路由
 * 读的是同一份，不会出现「面板看见的」与「路由得到的」两份目录。
 */
/** WorkBuddy 现在的模型目录（按区域：cn 和 global 各一份）。 */
export function workbuddyCatalog(providerId = "workbuddy-cn"): WorkBuddyModel[] {
  return workbuddyModelList(regionOf(providerId));
}

/** 换掉某个区域的 WorkBuddy 模型目录（上游刷新之后）。 */
export function setWorkbuddyCatalog(models: WorkBuddyModel[], providerId = "workbuddy-cn"): void {
  setWorkbuddyModelList(models, regionOf(providerId));
}

/**
 * 每个平台的模型目录 —— 面板这一层要的是**全量**。
 *
 * 一组一个**平台**：路径里那一段是平台 id，同一个平台下有两个账号也只有一组
 * 目录 —— 按账号分组会把同一批模型公布两遍。目录本身是平台的 kind 说的，跟
 * 是哪个账号无关。
 *
 * 只收有开着账号的平台：一个关着的上游不公布模型，请求它的时候也给一句清楚
 * 的「没启用」，而不是把它丢给一个不会回答的上游。
 *
 * 与 /v1/models 的差别是故意留着的：那边公布的是「现在接得了的」，用的是
 * 判定（lib/platform/platform-state.ts）—— 面板与路由必须是同一个答案；这边
 * 列的是全量：目标要在登录之前就能配上，先看见模型才谈得上配。
 */
export function catalogGroups(): CatalogGroup[] {
  const groups: CatalogGroup[] = [];
  const seen = new Set<string>();
  for (const row of listProviders()) {
    if (!row.enabled) continue;
    if (seen.has(row.platform)) continue;
    // 平台那一行没了（删了平台，账号行还在）：目录无处可归。不判这一下，已删
    // 平台的模型会借孤儿账号回到面板的目录里 —— 平台都没了，模型不该还在。
    if (!platformOfAny(row.platform)) continue;
    const kind = kindOf(row.kind);
    if (!kind) continue;
    const models = kind.models(row);
    if (!models.length) continue;
    seen.add(row.platform);
    groups.push({ group: row.platform, models });
  }
  return groups;
}

