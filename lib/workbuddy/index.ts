// lib/workbuddy/index.ts — WorkBuddy, as one module.
//
// The two regions are two platforms of this one kind. Registering is the
// composition root's job, not this file's.

import type { PlatformLoginFlow, PlatformModule } from "../upstream/platform-module.ts";
import { workbuddyKind } from "../kinds/workbuddy.ts";
import { workbuddyLoginFlow } from "./auth/login.ts";

// 两个值都住在别的模块里，读到第一次用为止：求值期读它们会被环撞成
// ReferenceError（见 lib/upstream/platform-module.ts 的惰性登记）。
let loginFlow: PlatformLoginFlow | undefined;

export const workbuddyModule: PlatformModule = {
  id: "workbuddy",
  get kind() {
    return workbuddyKind;
  },
  get loginFlow() {
    loginFlow ??= { kind: "workbuddy", flow: workbuddyLoginFlow };
    return loginFlow;
  },
};
