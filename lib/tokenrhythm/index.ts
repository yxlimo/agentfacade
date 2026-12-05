// lib/tokenrhythm/index.ts — TokenRhythm, as one module.
//
// tokenrhythm is a relay station the user adds as a platform row (kind `openai`);
// the code contributes its login chain and the wallet quota plugin. Registering
// is the composition root's job, not this file's.

import type { PlatformLoginFlow, PlatformModule } from "../upstream/platform-module.ts";
import { tokenRhythmLoginFlow } from "./accounts.ts";
import { tokenRhythmWalletPlugin } from "./quota-plugin.ts";

// 两个值都住在别的模块里，读到第一次用为止：求值期读它们会被环撞成
// ReferenceError（见 lib/upstream/platform-module.ts 的惰性登记）。
let loginFlow: PlatformLoginFlow | undefined;

export const tokenRhythmModule: PlatformModule = {
  id: "tokenrhythm",
  get loginFlow() {
    loginFlow ??= { kind: "tokenrhythm", flow: tokenRhythmLoginFlow };
    return loginFlow;
  },
  get quotaPlugin() {
    return tokenRhythmWalletPlugin;
  },
};
