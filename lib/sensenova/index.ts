// lib/sensenova/index.ts — SenseNova, as one module.
//
// sensenova is a platform row the user adds (kind `openai`); the code contributes
// its login chain and its quota plugin. Registering is the composition root's
// job, not this file's.

import type { PlatformLoginFlow, PlatformModule } from "../upstream/platform-module.ts";
import { senseNovaLoginFlow } from "./auth/flow.ts";
import { senseNovaPoolsPlugin } from "./quota-plugin.ts";

// 两个值都住在别的模块里，读到第一次用为止：求值期读它们会被环撞成
// ReferenceError（见 lib/upstream/platform-module.ts 的惰性登记）。
let loginFlow: PlatformLoginFlow | undefined;

export const sensenovaModule: PlatformModule = {
  id: "sensenova",
  get loginFlow() {
    loginFlow ??= { kind: "sensenova", flow: senseNovaLoginFlow };
    return loginFlow;
  },
  get quotaPlugin() {
    return senseNovaPoolsPlugin;
  },
};
