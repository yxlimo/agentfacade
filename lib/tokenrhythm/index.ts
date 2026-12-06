// lib/tokenrhythm/index.ts — TokenRhythm, as one module.
//
// tokenrhythm is a relay station the user adds as a platform row (kind `openai`);
// the code contributes its login chain and the wallet quota plugin. Registering
// is the composition root's job, not this file's.

import type { PlatformLoginFlow, PlatformModule } from "../upstream/platform-module.ts";
import { tokenRhythmLoginFlow } from "./accounts.ts";
import { tokenRhythmWalletPlugin } from "./quota-plugin.ts";
import { TOKENRHYTHM_CONFIG_GROUPS } from "./config-group.ts";

// 两个值都住在别的模块里，读到第一次用为止：求值期读它们会被环撞成
// ReferenceError（见 lib/upstream/platform-module.ts 的惰性登记）。
let loginFlow: PlatformLoginFlow | undefined;

export const tokenRhythmModule: PlatformModule = {
  id: "tokenrhythm",
  // 面板上这一家的设置落在哪一段，是这一家自己的事（./config-group.ts）。
  get configGroups() {
    return TOKENRHYTHM_CONFIG_GROUPS;
  },
  get loginFlow() {
    loginFlow ??= { kind: "tokenrhythm", flow: tokenRhythmLoginFlow };
    return loginFlow;
  },
  get quotaPlugin() {
    return tokenRhythmWalletPlugin;
  },
};
