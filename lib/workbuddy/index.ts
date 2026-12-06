// lib/workbuddy/index.ts — WorkBuddy, as one module.
//
// The two regions are two platforms of this one kind. Registering is the
// composition root's job, not this file's.

import type { PlatformLoginFlow, PlatformModule } from "../upstream/platform-module.ts";
import { workbuddyKind } from "../kinds/workbuddy.ts";
import { workbuddyLoginFlow } from "./auth/login.ts";
import { workbuddyHealth } from "./health.ts";
import { workbuddyCredential } from "./credential.ts";
import { workbuddySession } from "./session.ts";
import { WORKBUDDY_CONFIG_GROUPS } from "./config-group.ts";

// 两个值都住在别的模块里，读到第一次用为止：求值期读它们会被环撞成
// ReferenceError（见 lib/upstream/platform-module.ts 的惰性登记）。
let loginFlow: PlatformLoginFlow | undefined;

export const workbuddyModule: PlatformModule = {
  id: "workbuddy",
  // 面板上这一家的设置落在哪一段，是这一家自己的事（./config-group.ts）。
  get configGroups() {
    return WORKBUDDY_CONFIG_GROUPS;
  },
  get kind() {
    return workbuddyKind;
  },
  get loginFlow() {
    loginFlow ??= { kind: "workbuddy", flow: workbuddyLoginFlow };
    return loginFlow;
  },
  // 快照里 WorkBuddy 那一桶写成什么样，是这一家自己的事（./health.ts）。
  get refreshHealth() {
    return workbuddyHealth;
  },
  // 面板上「试一下」「刷新一下」问的是什么，也是这一家自己的事。
  get credential() {
    return workbuddyCredential;
  },
  // 启动时没有会话就自己登录（./session.ts）；登录之后该做什么，组合根补上。
  get ensureSession() {
    return workbuddySession;
  },
};
