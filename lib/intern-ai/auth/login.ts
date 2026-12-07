// lib/intern-ai/auth/login.ts — 登录并存会话：授权码换子站 token，落库，外加面板上用的凭据状态。

import {
  INTERN_AI_DISCOVERY_BASE,
  INTERN_AI_DISCOVERY_CLIENT_ID,
  internAiCredentials,
  internAiDiscoveryKey,
} from "../config.ts";
import { tokenFingerprint } from "../../account/token-fingerprint.ts";
import { setSecret } from "../../store/index.ts";
import { InternAiError, classify } from "./errors.ts";
import { USER_AGENT, TIMEOUT_MS, readJson } from "./http.ts";
// 上游的答复是什么形状由上游定：读字段前先收窄。
import { jsonObjectOf } from "../../dialect/json-value.ts";
import {
  ssoAuthorizationCode,
  ssoLogin,
  ssoUidFromToken,
  tokenExpiryMs,
  type InternAiCaptcha,
} from "./sso.ts";
import { accountId, loadSession, saveSession, sessionId, storedAccount, type InternAiSession } from "./session.ts";

/**
 * 换 token 的路径。
 *
 * 它挂在 discovery 这台机器上（不是个人中心那台：那台的 /api/v1/users/auth
 * 是错的路，回 -10007）。
 */
const DISCOVERY_AUTH_PATH = "/api/user-center/v1/users/auth";

/**
 * 授权码换 Discovery 子站的 token。
 *
 *   POST {discovery}/api/user-center/v1/users/auth   body {code}
 *
 * 换出来的 token 就是控制台接口要的那个 Bearer token。
 */
export async function exchangeCode(code: string): Promise<string> {
  const r = await fetch(`${INTERN_AI_DISCOVERY_BASE}${DISCOVERY_AUTH_PATH}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      Accept: "application/json",
      "User-Agent": USER_AGENT,
      Origin: INTERN_AI_DISCOVERY_BASE,
      Referer: `${INTERN_AI_DISCOVERY_BASE}/`,
    },
    body: JSON.stringify({ code }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await readJson(r);
  const token = jsonObjectOf(jsonObjectOf(body)?.data)?.token;
  if (!r.ok || !token) {
    throw classify(r.status, body, "Discovery 子站换 token 失败");
  }
  return String(token);
}

/** 登录的选项。 */
export interface InternAiLoginOptions {
  user?: string;
  password?: string;
  /**
   * 人机校验的三个值。
   *
   * 没给的话，登录会停在 SSO 那一步，错误里说清楚要什么。
   */
  captcha?: InternAiCaptcha;
}

/**
 * 登录并存会话。
 *
 * 走完三段，把子站的 token 存进数据库。
 */
export async function login(opts: InternAiLoginOptions = {}, providerId = "intern-ai"): Promise<InternAiSession> {
  const creds = internAiCredentials({ user: opts.user, password: opts.password }, storedAccount(providerId));
  if (!creds.user || !creds.password) {
    throw new InternAiError("config", "没有配置 intern-ai 的账号密码（INTERN_AI_USER / INTERN_AI_PASSWORD）", 500);
  }

  const cookie = await ssoLogin(creds.user, creds.password, opts.captcha);
  const code = await ssoAuthorizationCode(cookie, INTERN_AI_DISCOVERY_CLIENT_ID);
  const token = await exchangeCode(code);

  const session: InternAiSession = {
    token,
    ssoUid: ssoUidFromToken(token),
    obtainedAtMs: Date.now(),
    username: creds.user,
  };
  saveSession(session, providerId);
  // 账号密码也存一份：.env 不在了还能登录。
  setSecret(accountId(providerId), "account", {
    user: creds.user,
    password: creds.password,
    discoveryKey: storedAccount(providerId)?.discoveryKey ?? null,
  });
  return session;
}

/**
 * 把已经在浏览器里拿到的 token 存进来。
 *
 * 人机校验要人点，那就让人在浏览器里点完，把 `uaa-token` 拿过来存上。
 * 这条路跟 login() 换来的会话没有区别。
 */
export function importToken(token: string, providerId = "intern-ai"): InternAiSession {
  const stored = loadSession(providerId);
  const session: InternAiSession = {
    token,
    ssoUid: stored?.ssoUid ?? ssoUidFromToken(token),
    obtainedAtMs: stored?.obtainedAtMs ?? Date.now(),
    username: stored?.username ?? "",
  };
  saveSession(session, providerId);
  return session;
}

// —— 以下从 status.ts 并进来 ——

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
  let sessionStatus = "anonymous";
  if (session !== null) sessionStatus = remainingMs > 0 ? "authenticated" : "expired";
  return {
    source: sessionId(providerId),
    status: key ? "authenticated" : "missing",
    fingerprint: key ? tokenFingerprint(key) : "",
    detail: key ? "Discovery 的推理 key" : "账号上没有 Discovery 推理 key，请在面板上填一把",
    sessionStatus,
    username: session?.username ?? stored?.user ?? "",
    expiresAt: expiresAtMs ? new Date(expiresAtMs).toISOString() : "",
    remainingSec: Math.round(remainingMs / 1000),
    warning: remainingMs > 0 && remainingMs < WARN_MS,
    obtainedAt: session ? new Date(session.obtainedAtMs).toISOString() : "",
  };
}
