import { AuthError } from "../../core/auth-error.ts";
import type { Credential } from "../../account/credential.ts";
import { deadSession } from "../../account/dead-sessions.ts";
import { clearHint, ensureCredential as ensureCredentialShared, refreshSessionFlow, type CredentialCache } from "../../account/session.ts";
import { ENDPOINTS, REFRESH_PATH } from "./endpoints.ts";
import { authHeaders, hostOf, requestJson } from "./http.ts";
import { loadSession, loginHint, regionOf, saveSession, sessionId, toCredential, workbuddySessionFrom, type WorkBuddySession } from "./session.ts";
import { CACHE_MS, REFRESH_BUFFER_MS } from "./shared.ts";
import type { Json } from "../../core/json.ts";

/** Refresh the session when it is close to expiry, or when the token was rejected. */
/**
 * 换令牌：到了临期就换，没到就原样返回。
 *
 * 定时器每分钟问一次，所以「临期」这个判断放在这里：没到临期就什么都不做。
 *
 * 刷新时 refresh token 会轮换，而它是**一次性的**：同一份 session 被换两次，
 * 平台会当成重放，把整个会话的令牌一起撤掉。所以这份会话同一时刻只有一
 * 刷新者——定时器。请求那一条路不换令牌（它看到过期就报错）。
 */
export async function refreshSession(providerId = "workbuddy-cn"): Promise<WorkBuddySession> {
  const id = sessionId(providerId);
  return refreshSessionFlow<WorkBuddySession, Json | null>({
    id,
    load: () => loadSession(providerId),
    bufferMs: REFRESH_BUFFER_MS,
    request: async (session, signal) => {
      const region = session.region ?? regionOf(providerId);
      const base = ENDPOINTS[region];
      const res = await requestJson(`${base.base}${REFRESH_PATH}`, {
        method: "POST",
        signal,
        headers: {
          ...authHeaders(),
          "X-Refresh-Token": session.refreshToken,
          // The official client says where the refresh came from, and the
          // server has a strategy for each source.
          "X-Auth-Refresh-Source": "plugin",
          // The domain is the endpoint we are talking to, not the one the
          // login answered with.
          "X-Domain": hostOf(base.base),
        },
        body: "{}",
      });
      const code = res.body?.code ?? res.body?.msg ?? `HTTP ${res.status}`;
      return { ok: res.status === 200, status: res.status, code: String(code), body: res.body };
    },
    parse: (body, session) => workbuddySessionFrom(body, session),
    refused: (answer) => answer.status === 401 || answer.status === 403,
    hint: (code) =>
      `WorkBuddy 拒绝了刷新（${code}）。刷新时 token 会轮换，一份 session 同一时间只能有一个` +
      `持有者去刷新：另一台机器、另一份数据库副本、或者桌面端那份 store，只要有一份在刷新，` +
      `这份就失效。恢复：${clearHint(sessionId(providerId))}。`,
    save: (next) => saveSession(next, providerId),
    label: (session) => `workbuddy ${session.region ?? regionOf(providerId)}`,
    noSession: loginHint(providerId),
    invalidate: () => {
      cache = null;
    },
  });
}

let cache: CredentialCache | null = null;

export async function ensureCredential(providerId = "workbuddy-cn"): Promise<Credential> {
  return ensureCredentialShared<WorkBuddySession>({
    cache,
    setCache: (next) => {
      cache = next;
    },
    key: providerId,
    cacheMs: CACHE_MS,
    lockId: sessionId(providerId),
    // 令牌是定时器换的，这里只取现在这一份。
    session: () => loadSession(providerId),
    toCredential: (session) => toCredential(session, providerId),
    expired: (session) =>
      new AuthError(
        session ? `access token expired (generation ${session.generation})` : "no session",
        session
          ? `WorkBuddy token 已过期。服务会按临期刷新，若一直是这个状态，请${clearHint(sessionId(providerId))}。`
          : `没有登录。${clearHint(sessionId(providerId))}。`,
        503,
      ),
  });
}

/** Shape for /health — never throws, reports what is wrong instead. */
export function workbuddyStatus(providerId = "workbuddy-cn"): Record<string, unknown> {
  const session = loadSession(providerId);
  const region = session?.region ?? regionOf(providerId);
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
    uid: session.uid,
    nickname: session.nickname,
    domain: session.domain,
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
