// lib/workbuddy/credential.ts — what the panel's credential buttons ask WorkBuddy.

import { loadSession } from "./auth.ts";
import { fetchWorkBuddyCredits } from "./credits.ts";
import type { PlatformCredentialCheck } from "../upstream/platform-module.ts";

export const workbuddyCredential: PlatformCredentialCheck = {
  async test(account) {
    const credits = await fetchWorkBuddyCredits(account.id);
    if (credits.state !== "ok") {
      return { ok: false, message: credits.state === "unauthorized" ? credits.message : "无法读取签到状态" };
    }
    return { ok: true, message: `可用，今日已签到：${credits.value.checkedIn ? "是" : "否"}` };
  },
  async refresh(account) {
    const session = loadSession(account.id);
    if (!session) return { ok: false, message: "未登录，请在面板上登录一次", generation: 0 };
    return { ok: true, message: `会话由服务定时刷新（第 ${session.generation} 代）`, generation: session.generation };
  },
};
