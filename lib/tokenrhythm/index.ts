// lib/tokenrhythm/index.ts — TokenRhythm, as one plugin.
//
// tokenrhythm is a relay station the user adds as a platform row (kind `openai`);
// the code contributes its login chain and the wallet quota plugin. Applying is
// the composition root's job, not this file's.

import type { PlatformPlugin } from "../upstream/platform-plugin.ts";
import { tokenRhythmLoginFlow } from "./accounts.ts";
import { tokenRhythmWalletPlugin } from "./quota-plugin.ts";
import { TOKENRHYTHM_CONFIG_GROUPS } from "./config-group.ts";

export const tokenRhythmPlugin: PlatformPlugin = {
  id: "tokenrhythm",
  // 面板上这一家的设置落在哪一段，是这一家自己的事（./config-group.ts）。
  get configGroups() {
    return TOKENRHYTHM_CONFIG_GROUPS;
  },
  apply(ctx) {
    // 登记发生在第一次查询（组合根的初始化），不是模块求值期：图里有环，
    // 求值期读邻居的常量会撞成 ReferenceError。apply 被调时整张图都求值完了。
    ctx.login({ kind: "tokenrhythm", flow: tokenRhythmLoginFlow });
    ctx.quota(tokenRhythmWalletPlugin);
  },
};
