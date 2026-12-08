// lib/zcode/index.ts — ZCode, as one plugin.
//
// Applying is the composition root's job, not this file's.

// 转发由本家的 ./deliver.ts 提供，经 apply 里的 ctx.forward 登记。
import type { PlatformPlugin } from "../upstream/platform-plugin.ts";
import { zcodeKind } from "./kind.ts";
import { zcodeLoginFlow } from "./auth.ts";
import { zcodeHealth } from "./health.ts";
import { zcodeCredential } from "./credential.ts";
import { zcodeClaimJob } from "./jobs.ts";
import { ZCODE_CONFIG_GROUPS } from "./config-group.ts";
import { toZcode } from "./deliver.ts";

export const zcodePlugin: PlatformPlugin = {
  id: "zcode",
  // 面板上这一家的设置落在哪一段，是这一家自己的事（./config-group.ts）。
  get configGroups() {
    return ZCODE_CONFIG_GROUPS;
  },
  get kind() {
    return zcodeKind;
  },
  apply(ctx) {
    // 登记发生在第一次查询（组合根的初始化），不是模块求值期：图里有环，
    // 求值期读邻居的常量会撞成 ReferenceError。apply 被调时整张图都求值完了。
    ctx.login({ kind: "zcode", flow: zcodeLoginFlow });
    // 快照里 ZCode 那一桶写成什么样、领取的结论怎么并进来，是这一家自己的事
    // （./health.ts）。
    ctx.health(zcodeHealth);
    // 面板上「试一下」「刷新一下」问的是什么，也是这一家自己的事。
    ctx.credential(zcodeCredential);
    // 转发适配器就在本目录下（./deliver.ts）：它只往下引（lib/upstream/forward 的
    // 原语、lib/route 的路径决策），所以这一家自己登记，组合根不再替它挂。
    ctx.forward(toZcode);
    // 定时器上属于 ZCode 的那几步（./jobs.ts）。
    ctx.job(zcodeClaimJob);
  },
};
