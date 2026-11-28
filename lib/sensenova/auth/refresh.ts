// lib/sensenova/auth/refresh.ts — 用 refresh_token 换一份新会话。

import { SENSENOVA_CLIENT_ID, SENSENOVA_PLATFORM_BASE } from "../config.ts";
import { classify } from "./errors.ts";
import { TIMEOUT_MS, readJson } from "./http.ts";
import { saveSession, type SenseNovaSession } from "./session.ts";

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
  const body = await readJson(r);
  if (!r.ok || !body?.access_token) {
    throw classify(r.status, body, "刷新会话失败");
  }
  const next: SenseNovaSession = {
    ...session,
    accessToken: body.access_token,
    refreshToken: body.refresh_token ?? session.refreshToken,
    expiresAtMs: Date.now() + Math.max(60, Number(body.expires_in ?? 3600)) * 1000,
    obtainedAtMs: Date.now(),
  };
  saveSession(next, providerId);
  return next;
}
