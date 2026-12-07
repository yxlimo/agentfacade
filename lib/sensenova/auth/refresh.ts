// lib/sensenova/auth/refresh.ts — 用 refresh_token 换一份新会话，外加面板上用的凭据状态。

import { SENSENOVA_CLIENT_ID, SENSENOVA_PLATFORM_BASE, senseNovaApiKey } from "../config.ts";
import { tokenFingerprint } from "../../account/token-fingerprint.ts";
import { classify } from "./errors.ts";
import { TIMEOUT_MS, readJson } from "./http.ts";
import { loadSession, saveSession, sessionId, storedAccount, type OAuthTokenAnswer, type SenseNovaSession } from "./session.ts";

/** 用 refresh_token 换一份新会话。 */
export async function refreshSession(session: SenseNovaSession, providerId = "sensenova"): Promise<SenseNovaSession> {
  const r = await fetch(`${SENSENOVA_PLATFORM_BASE}/oauth2/token`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: SENSENOVA_CLIENT_ID,
      refresh_token: session.refreshToken,
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await readJson<OAuthTokenAnswer>(r);
  if (!r.ok || !body?.access_token) {
    throw classify(r.status, body, "刷新会话失败");
  }
  const next: SenseNovaSession = {
    ...session,
    accessToken: body.access_token,
    refreshToken: body.refresh_token || session.refreshToken,
    expiresAtMs: Date.now() + Math.max(60, Number(body.expires_in ?? 3600)) * 1000,
    obtainedAtMs: Date.now(),
  };
  saveSession(next, providerId);
  return next;
}

// —— 以下从 status.ts 并进来 ——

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
