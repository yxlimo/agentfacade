// lib/qoder/index.ts — Qoder, as one module.
//
// One kind, one login chain: the regions are two platforms of the same kind, so
// they share both. Registering is the composition root's job, not this file's.

import type { PlatformLoginFlow, PlatformModule } from "../upstream/platform-module.ts";
import { qoderKind } from "../kinds/qoder.ts";
import { qoderLoginFlow } from "./auth/login.ts";
import { qoderHealth } from "./health.ts";
import { qoderCredential } from "./credential.ts";
import { qoderSession } from "./session.ts";
import { QODER_CONFIG_GROUPS } from "./config-group.ts";

// 两个值都住在别的模块里，读到第一次用为止：求值期读它们会被环撞成
// ReferenceError（见 lib/upstream/platform-module.ts 的惰性登记）。
let loginFlow: PlatformLoginFlow | undefined;

export const qoderModule: PlatformModule = {
  id: "qoder",
  // 面板上这一家的设置落在哪一段，是这一家自己的事（./config-group.ts）。
  get configGroups() {
    return QODER_CONFIG_GROUPS;
  },
  get kind() {
    return qoderKind;
  },
  get loginFlow() {
    loginFlow ??= { kind: "qoder", flow: qoderLoginFlow };
    return loginFlow;
  },
  // 快照里 Qoder 那一桶写成什么样，是这一家自己的事（./health.ts）。
  get refreshHealth() {
    return qoderHealth;
  },
  // 面板上「试一下」「刷新一下」问的是什么，也是这一家自己的事。
  get credential() {
    return qoderCredential;
  },
  // 启动时没有会话就自己登录（./session.ts）；登录之后该做什么，组合根补上。
  get ensureSession() {
    return qoderSession;
  },
};
