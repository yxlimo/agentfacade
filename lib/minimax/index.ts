// lib/minimax/index.ts — MiniMax Code, as one module.
//
// Only the declaration lives here: the composition root
// (lib/runtime/platform-modules.ts) registers it, in the order it lists.
// Importing this file registers nothing.

import type { PlatformLoginFlow, PlatformModule } from "../upstream/platform-module.ts";
import { minimaxKind } from "../kinds/minimax.ts";
import { minimaxLoginFlow } from "./oauth/login.ts";

// 两个值都住在别的模块里，读到第一次用为止。求值期读它们就是在「谁先被拖起来」
// 那件事上赌运气：图里有环，撞上就是 ReferenceError（见惰性登记那一份注释）。
let loginFlow: PlatformLoginFlow | undefined;

export const minimaxModule: PlatformModule = {
  id: "minimax",
  get kind() {
    return minimaxKind;
  },
  get loginFlow() {
    loginFlow ??= { kind: "minimax", flow: minimaxLoginFlow };
    return loginFlow;
  },
};
