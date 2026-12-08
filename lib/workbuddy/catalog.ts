// lib/workbuddy/catalog.ts — WorkBuddy 的模型目录，按区域。
//
// 目录本身住在 lib/workbuddy/models.ts：刷新它的东西也住在那里，注册表与路由读
// 的是同一份，不会出现「面板看见的」与「路由得到的」两份目录。
//
// 为什么在这里：问目录的除了路由（lib/router/handle/context.ts），还有 admin 的
// 目录接口（lib/admin/upstreams/catalog.ts）—— 两侧读的是同一份。厂商自己的
// 目录属于厂商目录。

import { regionOf } from "./auth.ts";
import { setWorkbuddyModelList, workbuddyModelList, type WorkBuddyModel } from "./models.ts";

/** WorkBuddy 现在的模型目录（按区域：cn 和 global 各一份）。 */
export function workbuddyCatalog(providerId = "workbuddy-cn"): WorkBuddyModel[] {
  return workbuddyModelList(regionOf(providerId));
}

/** 换掉某个区域的 WorkBuddy 模型目录（上游刷新之后）。 */
export function setWorkbuddyCatalog(models: WorkBuddyModel[], providerId = "workbuddy-cn"): void {
  setWorkbuddyModelList(models, regionOf(providerId));
}
