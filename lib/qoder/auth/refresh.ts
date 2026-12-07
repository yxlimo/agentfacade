// lib/qoder/auth/refresh.ts — the refresh, the credential, and the standing.
//
// The session is ours alone (no desktop app to fight over a credential file
// with), so refreshing is unambiguous. The refresh token rotates on every
// call, so the file must survive restarts.

import { AuthError } from "../../core/auth-error.ts";
import type { Credential } from "../../account/credential.ts";
import { deadSession } from "../../account/dead-sessions.ts";
import {
  clearHint,
  ensureCredential as ensureCredentialShared,
  refreshSessionFlow,
  toCredential as credentialFromSession,
  type CredentialCache,
} from "../../account/session.ts";
import { CACHE_MS, ENDPOINTS, REFRESH_BUFFER_MS, USER_AGENT, WARN_MS } from "./endpoints.ts";
import { deviceIdentity, parseGrant } from "./device.ts";
import { loadSession, loginHint, regionOf, saveSession, sessionId, type QoderSession } from "./session.ts";

import type { Json } from "../../core/json.ts";
function machineFields(session: QoderSession): Record<string, string> {
  // The derived fingerprint, not the one that was stored at login time: the
  // account has to keep looking like the same machine.
  const identity = deviceIdentity(session.region);
  if (identity) {
    return {
      machine_id: identity.machineId,
      machine_token: identity.machineToken,
      machine_type: identity.machineType,
    };
  }
  return {
    machine_id: session.machineId,
    machine_token: session.machineToken,
    machine_type: session.machineType,
  };
}

async function postJson(
  endpoint: string,
  body: unknown,
  token?: string,
  signal?: AbortSignal,
): Promise<{ status: number; body: Json | undefined }> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": USER_AGENT,
  };
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify(body), signal });
  const parsed = await r.json().catch(() => undefined);
  return { status: r.status, body: parsed };
}

/** Refresh with the stored refresh token. The token rotates, so this must persist. */
/**
 * 换令牌：到了临期就换，没到就原样返回。
 *
 * 定时器每分钟问一次，所以「临期」这个判断放在这里：没到临期就什么都不做。
 *
 * 刷新时 refresh token 会轮换，而它是**一次性的**：同一份 session 被换两次，
 * 平台会当成重放，把整个会话的令牌一起撤掉。所以这份会话同一时刻只有一
 * 刷新者——定时器。请求那一条路不换令牌（它看到过期就报错）。
 */
export async function refreshSession(providerId = "qoder"): Promise<QoderSession> {
  const id = sessionId(providerId);
  return refreshSessionFlow<QoderSession, Json | undefined>({
    id,
    load: () => loadSession(providerId),
    bufferMs: REFRESH_BUFFER_MS,
    request: async (session, signal) => {
      const r = await postJson(
        `${ENDPOINTS[session.region ?? regionOf(providerId)].openapi}/api/v1/deviceToken/refresh`,
        { refresh_token: session.refreshToken, ...machineFields(session) },
        session.accessToken,
        signal,
      );
      const code = r.body?.errorCode ?? r.body?.code ?? r.body?.message ?? `HTTP ${r.status}`;
      return { ok: r.status === 200, status: r.status, code: String(code), body: r.body };
    },
    parse: (body, session) => parseGrant(body, session),
    refused: (answer) => answer.status === 401 || answer.status === 403,
    hint: (code) =>
      `Qoder 拒绝了刷新（${code}）。刷新时 token 会轮换，一份 session 同一时间只能有一个` +
      `持有者去刷新：另一台机器、另一份数据库副本、或者桌面端那份 store，只要有一份在刷新，` +
      `这份就失效。恢复：${clearHint(sessionId(providerId))}。`,
    save: (next) => saveSession(next, providerId),
    label: (session) => `qoder ${session.region ?? regionOf(providerId)}`,
    noSession: loginHint(providerId),
    invalidate: () => {
      cache = null;
    },
  });
}

let cache: CredentialCache | null = null;

function toCredential(session: QoderSession): Credential {
  return credentialFromSession(session, {
    source: sessionId(session.region),
    owner: "oauth",
    warnMs: WARN_MS,
    clientId: session.clientId,
    audience: "qoder",
    region: session.region,
  });
}

/**
 * Credential for the proxy.
 *
 * The mode says who refreshes when: the timer refreshes a token that is due,
 * a request waits for that and only refreshes a token that is already dead.
 */
export async function ensureCredential(providerId = "qoder"): Promise<Credential> {
  return ensureCredentialShared<QoderSession>({
    cache,
    setCache: (next) => {
      cache = next;
    },
    key: providerId,
    cacheMs: CACHE_MS,
    lockId: sessionId(providerId),
    // 令牌是定时器换的，这里只取现在这一份。
    session: () => loadSession(providerId),
    toCredential,
    expired: (session) =>
      new AuthError(
        session ? `access token expired (generation ${session.generation})` : "no session",
        session
          ? `Qoder token 已过期。服务会按临期刷新，若一直是这个状态，请${clearHint(sessionId(providerId))}。`
          : `没有登录。${clearHint(sessionId(providerId))}。`,
        503,
      ),
  });
}

/** Shape for /health — never throws, reports what is wrong instead. */
export function qoderStatus(providerId = "qoder"): Record<string, unknown> {
  const region = regionOf(providerId);
  const session = loadSession(providerId);
  if (!session) {
    return { region, source: sessionId(providerId), status: "anonymous", error: "no session", hint: loginHint(providerId) };
  }
  const remainingMs = session.expiresAtMs - Date.now();
  // 平台拒过这份会话：令牌没了，换令牌也没用，只能重新授权。
  const refused = deadSession(sessionId(providerId));
  if (refused) {
    return {
      source: sessionId(providerId),
      status: "expired",
      error: "这份会话已经失效，需要重新授权",
      hint: refused,
      warning: true,
      generation: session.generation,
      expiresAt: new Date(session.expiresAtMs).toISOString(),
      remainingSec: Math.round(remainingMs / 1000),
    };
  }
  return {
    region,
    source: sessionId(providerId),
    status: remainingMs > 0 ? "authenticated" : "expired",
    clientId: session.clientId,
    userId: session.userId,
    generation: session.generation,
    expiresAt: new Date(session.expiresAtMs).toISOString(),
    remainingSec: Math.round(remainingMs / 1000),
    // The warning means "nobody can fix this": the token is gone and the
    // refresh did not replace it. A token that is merely about to expire is
    // normal -- the refresh handles it.
    warning: remainingMs <= 0,
    refreshBufferSec: Math.round(REFRESH_BUFFER_MS / 1000),
    loginAt: new Date(session.loginAtMs).toISOString(),
    lastRefreshAt: new Date(session.refreshedAtMs).toISOString(),
  };
}
/**
 * What the account itself says about its standing.
 *
 * A valid token does not mean the account may make requests: Qoder gates on a
 * whitelist that can reject an account because of where the request comes from
 * (`NoIpPermission`), because the app was disabled (`AppDisable`), or because the
 * login lapsed (`LoginExpire`). Those all surface at inference time as an opaque
 * failure, so the proxy asks the server instead of guessing from a 403 later.
 */
