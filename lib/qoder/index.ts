// lib/qoder/index.ts — Qoder, as one plugin.
//
// One kind, one login chain: the regions are two platforms of the same kind, so
// they share both. Applying is the composition root's job, not this file's.

import type { PlatformPlugin } from "../upstream/platform-plugin.ts";
import { qoderKind } from "./kind.ts";
import { qoderLoginFlow } from "./auth/login.ts";
import { qoderHealth } from "./health.ts";
import { qoderCredential } from "./credential.ts";
import { qoderSession } from "./session.ts";
import { QODER_CONFIG_GROUPS } from "./config-group.ts";
import { toQoder } from "./deliver/index.ts";

export const qoderPlugin: PlatformPlugin = {
  id: "qoder",
  // 面板上这一家的设置落在哪一段，是这一家自己的事（./config-group.ts）。
  get configGroups() {
    return QODER_CONFIG_GROUPS;
  },
  get kind() {
    return qoderKind;
  },
  apply(ctx) {
    // 登记发生在第一次查询（组合根的初始化），不是模块求值期：图里有环，
    // 求值期读邻居的常量会撞成 ReferenceError。apply 被调时整张图都求值完了。
    ctx.login({ kind: "qoder", flow: qoderLoginFlow });
    // 快照里 Qoder 那一桶写成什么样，是这一家自己的事（./health.ts）。
    ctx.health(qoderHealth);
    // 面板上「试一下」「刷新一下」问的是什么，也是这一家自己的事。
    ctx.credential(qoderCredential);
    // 转发适配器就在本目录下（./deliver/）：它只往下引（lib/upstream/forward 的
    // 原语、lib/route 的路径决策），所以这一家自己登记，组合根不再替它挂。
    ctx.forward(toQoder);
    // 启动时没有会话就自己登录（./session.ts）；登录之后该做什么（签到那一步，
    // runBenefits），组合根注入 —— 那一步要引 runtime，这个文件不引。
    ctx.startup(qoderSession);
  },
};
