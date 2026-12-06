// lib/zcode/index.ts — ZCode, as one module.
//
// Registering is the composition root's job, not this file's.

import type { PlatformLoginFlow, PlatformModule } from "../upstream/platform-module.ts";
import { zcodeKind } from "../kinds/zcode.ts";
import { zcodeLoginFlow } from "./auth.ts";
import { zcodeHealth } from "./health.ts";
import { zcodeCredential } from "./credential.ts";
import { zcodeClaimJob } from "./jobs.ts";
import { ZCODE_CONFIG_GROUPS } from "./config-group.ts";

// 两个值都住在别的模块里，读到第一次用为止：求值期读它们会被环撞成
// ReferenceError（见 lib/upstream/platform-module.ts 的惰性登记）。
let loginFlow: PlatformLoginFlow | undefined;

export const zcodeModule: PlatformModule = {
  id: "zcode",
  // 面板上这一家的设置落在哪一段，是这一家自己的事（./config-group.ts）。
  get configGroups() {
    return ZCODE_CONFIG_GROUPS;
  },
  get kind() {
    return zcodeKind;
  },
  get loginFlow() {
    loginFlow ??= { kind: "zcode", flow: zcodeLoginFlow };
    return loginFlow;
  },
  // 快照里 ZCode 那一桶写成什么样、领取的结论怎么并进来，是这一家自己的事
  // （./health.ts）。
  get refreshHealth() {
    return zcodeHealth;
  },
  // 面板上「试一下」「刷新一下」问的是什么，也是这一家自己的事。
  get credential() {
    return zcodeCredential;
  },
  // 定时器上属于 ZCode 的那几步（./jobs.ts）。
  get periodicJobs() {
    return [zcodeClaimJob];
  },
};
