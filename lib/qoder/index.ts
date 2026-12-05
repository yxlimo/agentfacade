// lib/qoder/index.ts — Qoder, as one module.
//
// One kind, one login chain: the regions are two platforms of the same kind, so
// they share both. Registering is the composition root's job, not this file's.

import type { PlatformLoginFlow, PlatformModule } from "../upstream/platform-module.ts";
import { qoderKind } from "../kinds/qoder.ts";
import { qoderLoginFlow } from "./auth/login.ts";

// 两个值都住在别的模块里，读到第一次用为止：求值期读它们会被环撞成
// ReferenceError（见 lib/upstream/platform-module.ts 的惰性登记）。
let loginFlow: PlatformLoginFlow | undefined;

export const qoderModule: PlatformModule = {
  id: "qoder",
  get kind() {
    return qoderKind;
  },
  get loginFlow() {
    loginFlow ??= { kind: "qoder", flow: qoderLoginFlow };
    return loginFlow;
  },
};
