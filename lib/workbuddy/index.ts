// lib/workbuddy/index.ts — WorkBuddy, as one plugin.
//
// The two regions are two platforms of this one kind. Applying is the
// composition root's job, not this file's.

import type { PlatformPlugin } from "../upstream/platform-plugin.ts";
import { workbuddyKind } from "./kind.ts";
import { workbuddyLoginFlow } from "./auth/login.ts";
import { workbuddyHealth } from "./health.ts";
import { workbuddyCredential } from "./credential.ts";
import { workbuddySession } from "./session.ts";
import { WORKBUDDY_CONFIG_GROUPS } from "./config-group.ts";
import { toWorkBuddy } from "./deliver.ts";

export const workbuddyPlugin: PlatformPlugin = {
  id: "workbuddy",
  // 面板上这一家的设置落在哪一段，是这一家自己的事（./config-group.ts）。
  get configGroups() {
    return WORKBUDDY_CONFIG_GROUPS;
  },
  get kind() {
    return workbuddyKind;
  },
  apply(ctx) {
    // 登记发生在第一次查询（组合根的初始化），不是模块求值期：图里有环，
    // 求值期读邻居的常量会撞成 ReferenceError。apply 被调时整张图都求值完了。
    ctx.login({ kind: "workbuddy", flow: workbuddyLoginFlow });
    // 快照里 WorkBuddy 那一桶写成什么样，是这一家自己的事（./health.ts）。
    ctx.health(workbuddyHealth);
    // 面板上「试一下」「刷新一下」问的是什么，也是这一家自己的事。
    ctx.credential(workbuddyCredential);
    // 转发适配器就在本目录下（./deliver.ts）：它只往下引（lib/upstream/forward 的
    // 原语、lib/route 的路径决策），所以这一家自己登记，组合根不再替它挂。
    ctx.forward(toWorkBuddy);
    // 启动时没有会话就自己登录（./session.ts）；登录之后该做什么（目录刷新
    // 加签到，都要 router 那一层），组合根注入 —— 这个文件不引 lib/router。
    ctx.startup(workbuddySession);
  },
};
