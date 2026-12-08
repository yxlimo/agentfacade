// lib/minimax/index.ts — MiniMax Code, as one plugin.
//
// Only the declaration lives here: the composition root
// (lib/runtime/platform-modules.ts) applies it, in the order it lists.
// Importing this file registers nothing.

import type { PlatformPlugin } from "../upstream/platform-plugin.ts";
import { minimaxKind } from "./kind.ts";
import { minimaxLoginFlow } from "./oauth/login.ts";
import { minimaxHealth } from "./health.ts";
import { minimaxCredential } from "./credential.ts";
import { minimaxSession } from "./session.ts";
import { MINIMAX_CONFIG_GROUPS } from "./config-group.ts";
import { toMinimax } from "./deliver.ts";

export const minimaxPlugin: PlatformPlugin = {
  id: "minimax",
  // 面板上这一家的设置落在哪一段，是这一家自己的事（./config-group.ts）。
  get configGroups() {
    return MINIMAX_CONFIG_GROUPS;
  },
  get kind() {
    return minimaxKind;
  },
  apply(ctx) {
    // 登记发生在第一次查询（组合根的初始化），不是模块求值期：图里有环，
    // 求值期读邻居的常量会撞成 ReferenceError。apply 被调时整张图都求值完了。
    ctx.login({ kind: "minimax", flow: minimaxLoginFlow });
    // 快照里 MiniMax 那一桶写成什么样，是这一家自己的事（./health.ts）。
    ctx.health(minimaxHealth);
    // 面板上「试一下」「刷新一下」问的是什么，也是这一家自己的事。
    ctx.credential(minimaxCredential);
    // 转发适配器就在本目录下（./deliver.ts）：它只往下引（lib/upstream/forward 的
    // 原语、lib/route 的路径决策），所以这一家自己登记，组合根不再替它挂。
    ctx.forward(toMinimax);
    // 启动时没有会话就自己登录（./session.ts）；登录之后该做什么，组合根补上。
    ctx.startup(minimaxSession);
  },
};
