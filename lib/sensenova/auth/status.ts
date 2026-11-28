// lib/sensenova/auth/status.ts — 面板上用的凭据状态。

import { senseNovaApiKey } from "../config.ts";
import { tokenFingerprint } from "../../credential.ts";
import { loadSession, sessionId, storedAccount } from "./session.ts";

/** 多久算快到期（毫秒）。到了就用刷新换新的。 */

/** 面板上的「快到期」提示线（毫秒）。 */
const WARN_MS = 5 * 60 * 1000;

/**
 * 面板上用的凭据状态。
 *
 * 干活的是那把推理 key：没有它，登录了也一个请求也发不出去。所以这里报的是
 * key，会话的情况另放在 sessionStatus 里。
 */
export function senseNovaStatus(providerId = "sensenova"): Record<string, unknown> {
  const stored = storedAccount(providerId);
  const key = senseNovaApiKey(stored?.apiKey);
  const session = loadSession(providerId);
  const remainingMs = session ? session.expiresAtMs - Date.now() : 0;
  return {
    source: sessionId(providerId),
    status: key ? "authenticated" : "missing",
    fingerprint: key ? tokenFingerprint(key) : "",
    detail: key ? "推理用的 API key" : "账号上没有推理用的 API key，请在面板上填一把",
    sessionStatus: !session ? "anonymous" : remainingMs > 0 ? "authenticated" : "expired",
    username: session?.username ?? stored?.user ?? "",
    expiresAt: session ? new Date(session.expiresAtMs).toISOString() : "",
    remainingSec: Math.round(remainingMs / 1000),
    warning: remainingMs > 0 && remainingMs < WARN_MS,
    obtainedAt: session ? new Date(session.obtainedAtMs).toISOString() : "",
  };
}
