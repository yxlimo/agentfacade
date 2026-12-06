// lib/minimax/index.ts — MiniMax Code, as one module.
//
// Only the declaration lives here: the composition root
// (lib/runtime/platform-modules.ts) registers it, in the order it lists.
// Importing this file registers nothing.

import type { PlatformLoginFlow, PlatformModule } from "../upstream/platform-module.ts";
import { minimaxKind } from "../kinds/minimax.ts";
import { minimaxLoginFlow } from "./oauth/login.ts";
import { minimaxHealth } from "./health.ts";
import { minimaxCredential } from "./credential.ts";
import { minimaxSession } from "./session.ts";
import { MINIMAX_CONFIG_GROUPS } from "./config-group.ts";

// 两个值都住在别的模块里，读到第一次用为止。求值期读它们就是在「谁先被拖起来」
// 那件事上赌运气：图里有环，撞上就是 ReferenceError（见惰性登记那一份注释）。
let loginFlow: PlatformLoginFlow | undefined;

export const minimaxModule: PlatformModule = {
  id: "minimax",
  // 面板上这一家的设置落在哪一段，是这一家自己的事（./config-group.ts）。
  get configGroups() {
    return MINIMAX_CONFIG_GROUPS;
  },
  get kind() {
    return minimaxKind;
  },
  get loginFlow() {
    loginFlow ??= { kind: "minimax", flow: minimaxLoginFlow };
    return loginFlow;
  },
  // 快照里 MiniMax 那一桶写成什么样，是这一家自己的事（./health.ts）。
  get refreshHealth() {
    return minimaxHealth;
  },
  // 面板上「试一下」「刷新一下」问的是什么，也是这一家自己的事。
  get credential() {
    return minimaxCredential;
  },
  // 启动时没有会话就自己登录（./session.ts）；登录之后该做什么，组合根补上。
  get ensureSession() {
    return minimaxSession;
  },
};
