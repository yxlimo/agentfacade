// lib/qoder/credential.ts — what the panel's credential buttons ask Qoder.

import { checkAccountHealth } from "./credits.ts";
import { loadSession } from "./auth.ts";
import type { PlatformCredentialCheck } from "../upstream/platform-plugin.ts";

export const qoderCredential: PlatformCredentialCheck = {
  async test(account) {
    const health = await checkAccountHealth(account.id);
    return health.usable
      ? { ok: true, message: `账号可用（${health.whitelistStatus ?? "PASS"}）` }
      : { ok: false, message: health.reason || health.hint || "账号不可用" };
  },
  async refresh(account) {
    // 只读现在这一份：换令牌是定时器的事，这里换了就跟定时器撞上了。
    const session = loadSession(account.id);
    if (!session) return { ok: false, message: "未登录，请在面板上登录一次", generation: 0 };
    return { ok: true, message: `会话由服务定时刷新（第 ${session.generation} 代）`, generation: session.generation };
  },
};
