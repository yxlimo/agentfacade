// lib/qiniu/index.ts — 七牛云, as one plugin.
//
// qiniu is a platform row the user adds (kind `openai`), not a kind of its own:
// what the code knows about it is how to read its quota. Applying is the
// composition root's job, not this file's.

import type { PlatformPlugin } from "../upstream/platform-plugin.ts";
import { qiniuQuotaPlugin } from "./quota-plugin.ts";

export const qiniuPlugin: PlatformPlugin = {
  id: "qiniu",
  apply(ctx) {
    // 登记发生在第一次查询（组合根的初始化），不是模块求值期：图里有环，
    // 求值期读邻居的常量会撞成 ReferenceError。apply 被调时整张图都求值完了。
    ctx.quota(qiniuQuotaPlugin);
  },
};
