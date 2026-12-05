// lib/qiniu/index.ts — 七牛云, as one module.
//
// qiniu is a platform row the user adds (kind `openai`), not a kind of its own:
// what the code knows about it is how to read its quota. Registering is the
// composition root's job, not this file's.

import type { PlatformModule } from "../upstream/platform-module.ts";
import { qiniuQuotaPlugin } from "./quota-plugin.ts";

// 插件住在别的模块里，读到第一次用为止：求值期读它会被环撞成
// ReferenceError（见 lib/upstream/platform-module.ts 的惰性登记）。
export const qiniuModule: PlatformModule = {
  id: "qiniu",
  get quotaPlugin() {
    return qiniuQuotaPlugin;
  },
};
