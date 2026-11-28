// lib/intern-ai/auth/status.ts — 面板上用的凭据状态。

import { internAiDiscoveryKey } from "../config.ts";
import { tokenFingerprint } from "../../credential.ts";
import { loadSession, sessionId, storedAccount } from "./session.ts";
import { tokenExpiryMs } from "./token.ts";

/** 面板上的「快到期」提示线（毫秒）。 */
const WARN_MS = 24 * 3600 * 1000;

/**
 * 面板上用的凭据状态。
 *
 * 与 SenseNova 一样：推理端点认的是 Discovery 那把 key，不是登录态。所以这里
 * 报的是 key，会话的情况另放在 sessionStatus 里。
 */
export function internAiStatus(providerId = "intern-ai"): Record<string, unknown> {
  const stored = storedAccount(providerId);
  const key = internAiDiscoveryKey(stored?.discoveryKey);
  const session = loadSession(providerId);
  // 会话里的 token 是 JWT，载荷里的 exp 是它到期的时刻。
  const expiresAtMs = session ? tokenExpiryMs(session.token) : 0;
  const remainingMs = expiresAtMs ? expiresAtMs - Date.now() : 0;
  return {
    source: sessionId(providerId),
    status: key ? "authenticated" : "missing",
    fingerprint: key ? tokenFingerprint(key) : "",
    detail: key ? "Discovery 的推理 key" : "账号上没有 Discovery 推理 key，请在面板上填一把",
    sessionStatus: !session ? "anonymous" : remainingMs > 0 ? "authenticated" : "expired",
    username: session?.username ?? stored?.user ?? "",
    expiresAt: expiresAtMs ? new Date(expiresAtMs).toISOString() : "",
    remainingSec: Math.round(remainingMs / 1000),
    warning: remainingMs > 0 && remainingMs < WARN_MS,
    obtainedAt: session ? new Date(session.obtainedAtMs).toISOString() : "",
  };
}
