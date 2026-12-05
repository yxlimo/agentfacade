// lib/intern-ai/index.ts — 书生·端砚, as one module.
//
// intern-ai is a platform row the user adds (kind `openai`); the code contributes
// its login chain and its quota plugin. Registering is the composition root's
// job, not this file's.

import type { PlatformLoginFlow, PlatformModule } from "../upstream/platform-module.ts";
import { internAiLoginFlow } from "./login-flow.ts";
import { internAiCreditsPlugin } from "./quota-plugin.ts";

// 两个值都住在别的模块里，读到第一次用为止：求值期读它们会被环撞成
// ReferenceError（见 lib/upstream/platform-module.ts 的惰性登记）。
let loginFlow: PlatformLoginFlow | undefined;

export const internAiModule: PlatformModule = {
  id: "intern-ai",
  get loginFlow() {
    loginFlow ??= { kind: "intern-ai", flow: internAiLoginFlow };
    return loginFlow;
  },
  get quotaPlugin() {
    return internAiCreditsPlugin;
  },
};
