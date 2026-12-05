// lib/zcode/index.ts — ZCode, as one module.
//
// Registering is the composition root's job, not this file's.

import type { PlatformLoginFlow, PlatformModule } from "../upstream/platform-module.ts";
import { zcodeKind } from "../kinds/zcode.ts";
import { zcodeLoginFlow } from "./auth.ts";

// 两个值都住在别的模块里，读到第一次用为止：求值期读它们会被环撞成
// ReferenceError（见 lib/upstream/platform-module.ts 的惰性登记）。
let loginFlow: PlatformLoginFlow | undefined;

export const zcodeModule: PlatformModule = {
  id: "zcode",
  get kind() {
    return zcodeKind;
  },
  get loginFlow() {
    loginFlow ??= { kind: "zcode", flow: zcodeLoginFlow };
    return loginFlow;
  },
};
