// lib/zcode/credential.ts — what the panel's credential buttons ask ZCode.
//
// The token is a JWT with no refresh channel: when it is spent, the only way back
// is another login, so "refresh" has nothing to do but say so.

import { zcodeStatus } from "./auth.ts";
import type { PlatformCredentialCheck } from "../upstream/platform-module.ts";

export const zcodeCredential: PlatformCredentialCheck = {
  async test(account) {
    // ZCode 的令牌没有刷新通道，过期了只能重登，所以这里只能看它还在不在。
    const status = zcodeStatus(account.id);
    const state = String(status.status ?? "");
    if (state === "authenticated") return { ok: true, message: "可用" };
    if (state === "expired") return { ok: false, message: "令牌已过期，需要重新登录" };
    return { ok: false, message: "未登录 ZCode" };
  },
  async refresh() {
    return { ok: false, message: "ZCode 的令牌没有刷新通道，过期后需要重新登录", generation: 0 };
  },
};
