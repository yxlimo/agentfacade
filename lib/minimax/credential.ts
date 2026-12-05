// lib/minimax/credential.ts — what the panel's credential buttons ask MiniMax.
//
// A MiniMax session is refreshed by the timer, never by hand: there is one
// refresher (lib/runtime/periodic.ts) and a manual call here would race it.

import { readCredential } from "./auth.ts";
import type { PlatformCredentialCheck } from "../upstream/platform-module.ts";

export const minimaxCredential: PlatformCredentialCheck = {
  async test(account) {
    const cred = await readCredential(account.id);
    return {
      ok: true,
      message: `可用，第 ${cred.generation} 代，剩余 ${Math.round(cred.remainingMs / 60000)} 分钟`,
    };
  },
  async refresh(account) {
    // 会话由服务定时刷新（客户端就是这么干的），手动刷新没有意义；
    // 失效了的会话只能重新授权。
    const cred = await readCredential(account.id);
    if (cred.status !== "authenticated") {
      return { ok: false, message: "这份会话已失效，需要重新登录（在面板上登录一次）", generation: cred.generation };
    }
    return {
      ok: true,
      message: `会话由服务定时刷新（第 ${cred.generation} 代，剩余 ${Math.round(cred.remainingMs / 60000)} 分钟）`,
      generation: cred.generation,
    };
  },
};
