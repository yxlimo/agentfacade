// lib/minimax/oauth/refresh.ts — the credential the transport spends, and the
// refresh that keeps it alive.
import { AuthError } from "../../core/auth-error.ts";
import type { Credential } from "../../account/credential.ts";
import { deadSession } from "../../account/dead-sessions.ts";
import { clearHint, ensureCredential as ensureCredentialShared, refreshSessionFlow, toCredential as credentialFromSession, type CredentialCache } from "../../account/session.ts";
import { deleteSecret } from "../../store/index.ts";
import { AUDIENCE, CACHE_MS, CLIENT_ID, ORIGIN, REFRESH_BUFFER_MS, SCOPES, sessionId } from "./endpoints.ts";
import { parseGrant, postForm, sessionFromGrant } from "./shared.ts";
import { loadSession, loginHint, saveSession, type Session } from "./session.ts";
import { WARN_MS } from "../warn-ms.ts";

let cache: CredentialCache | null = null;

function toCredential(session: Session, providerId: string): Credential {
  return credentialFromSession(session, {
    source: sessionId(providerId),
    owner: "oauth",
    warnMs: WARN_MS,
    status: "authenticated",
    clientId: session.clientId,
    audience: session.audience,
    scopes: session.scopes,
    region: session.region,
  });
}

/**
 * Refresh the session with the stored refresh token. The refresh token rotates on every
 * call, so the write must happen even when the caller only wanted a status.
 */
/**
 * 换令牌：到了临期就换，没到就原样返回。
 *
 * 定时器每分钟问一次，所以「临期」这个判断放在这里：没到临期就什么都不做。
 *
 * 刷新时 refresh token 会轮换，而它是**一次性的**：同一份 session 被换两次，
 * 平台会当成重放，把**整个会话**的令牌一起撤掉。所以这份会话同一时刻只有
 * 一个刷新者——定时器。请求那一条路不换令牌（它看到过期就报错）。
 */
export async function refreshSession(providerId = "minimax"): Promise<Session> {
  const id = sessionId(providerId);
  return refreshSessionFlow<Session, Record<string, unknown>>({
    id,
    load: () => loadSession(providerId),
    bufferMs: REFRESH_BUFFER_MS,
    request: async (session, signal) => {
      const r = await postForm(
        `${ORIGIN}/oauth2/token`,
        {
          grant_type: "refresh_token",
          refresh_token: session.refreshToken,
          client_id: CLIENT_ID,
          scope: SCOPES.join(" "),
          audience: AUDIENCE,
        },
        signal,
      );
      return { ok: r.ok, status: r.status, code: r.error ?? `HTTP ${r.status}`, body: r.body };
    },
    parse: (body, session) => sessionFromGrant(parseGrant(body), session),
    refused: (answer) =>
      answer.code === "invalid_grant" || answer.code === "invalid_token" || answer.status === 401,
    hint: (code) =>
      `这个会话的 refresh token 被平台拒了（${code}）。刷新时 token 会轮换，所以一份 session ` +
      `同一时间只能有一个持有者：另一台机器、另一份数据库副本、或者桌面端那份 store，` +
      `只要有一份在刷新，这份就作废。而且平台会把**同一个账号**的其它会话一起撤掉——` +
      `所以两个 MiniMax 账号会同时报 503。` +
      `恢复：在面板上重新登录这个账号；或者${clearHint(sessionId(providerId))}，` +
      `服务会重新登录。`,
    save: (next) => saveSession(next, providerId),
    label: () => `minimax/${providerId}`,
    noSession: loginHint(providerId),
    invalidate: () => {
      cache = null;
    },
    extra: (next) => `scope ${next.scopes.join(",") || "?"}`,
  });
}

/**
 * Credential for the proxy. Cached for CACHE_MS; `force` means "the token we just sent
 * was rejected, get a new one" and refreshes unconditionally.
 */
export async function ensureCredential(providerId = "minimax"): Promise<Credential> {
  return ensureCredentialShared({
    cache,
    setCache: (next) => {
      cache = next;
    },
    cacheMs: CACHE_MS,
    // 缓存是模块级的，两个账号共用一份：所以缓存里要记着它是哪个账号的。
    // 不然 A 的凭据会被当成 B 的发出去（同一个平台账号时能用，但代次就乱了）。
    key: providerId,
    lockId: sessionId(providerId),
    // 令牌是定时器换的，这里只取现在这一份。
    session: () => loadSession(providerId),
    toCredential: (session) => toCredential(session, providerId),
    expired: (session) =>
      new AuthError(
        session ? `access token expired (generation ${session.generation})` : "no session",
        session
          ? `token 已过期。服务会按临期刷新，若一直是这个状态，请${clearHint(sessionId(providerId))}。`
          : `没有登录。${clearHint(sessionId(providerId))}。`,
        503,
      ),
  });
}

export async function revoke(providerId = "minimax"): Promise<void> {
  const session = loadSession(providerId);
  if (!session) return;
  const r = await postForm(`${ORIGIN}/oauth2/revoke`, {
    token: session.refreshToken,
    token_type_hint: "refresh_token",
    client_id: CLIENT_ID,
  });
  if (!r.ok) throw new AuthError(`revoke failed (${r.error ?? `HTTP ${r.status}`})`, "撤销失败。", 502);
  try {
    deleteSecret(sessionId(providerId));
  } catch {
    /* already gone */
  }
  cache = null;
}

/** Shape for /health — never throws, reports what is wrong instead. */
export function oauthStatus(providerId = "minimax"): Record<string, unknown> {
  const session = loadSession(providerId);
  if (!session) {
    return { source: sessionId(providerId), status: "anonymous", error: "no session", hint: loginHint(providerId) };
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
    source: sessionId(providerId),
    status: remainingMs > 0 ? "authenticated" : "expired",
    clientId: session.clientId,
    audience: session.audience,
    scopes: session.scopes,
    region: session.region,
    generation: session.generation,
    expiresAt: new Date(session.expiresAtMs).toISOString(),
    remainingSec: Math.round(remainingMs / 1000),
    // The warning means "nobody can fix this": the token is gone and the
    // refresh did not replace it. A token that is merely about to expire is
    // normal -- the refresh handles it (the watcher does it before the
    // request does), so warning about it would cry wolf every hour.
    warning: remainingMs <= 0,
    refreshBufferSec: Math.round(REFRESH_BUFFER_MS / 1000),
    loginAt: new Date(session.loginAtMs).toISOString(),
    lastRefreshAt: new Date(session.refreshedAtMs).toISOString(),
    ...(session.subject ? { subject: session.subject } : {}),
    ...(session.accountId ? { accountId: session.accountId } : {}),
  };
}
