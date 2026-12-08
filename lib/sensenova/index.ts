// lib/sensenova/index.ts — SenseNova, as one plugin.
//
// sensenova is a platform row the user adds (kind `openai`); the code contributes
// its login chain and its quota plugin. Applying is the composition root's job,
// not this file's.

import type { PlatformPlugin } from "../upstream/platform-plugin.ts";
import { senseNovaLoginFlow } from "./auth/flow.ts";
import { senseNovaPoolsPlugin } from "./quota-plugin.ts";
import { SENSENOVA_CONFIG_GROUPS } from "./config-group.ts";

export const sensenovaPlugin: PlatformPlugin = {
  id: "sensenova",
  // 面板上这一家的设置落在哪一段，是这一家自己的事（./config-group.ts）。
  get configGroups() {
    return SENSENOVA_CONFIG_GROUPS;
  },
  apply(ctx) {
    // 登记发生在第一次查询（组合根的初始化），不是模块求值期：图里有环，
    // 求值期读邻居的常量会撞成 ReferenceError。apply 被调时整张图都求值完了。
    ctx.login({ kind: "sensenova", flow: senseNovaLoginFlow });
    ctx.quota(senseNovaPoolsPlugin);
  },
};
