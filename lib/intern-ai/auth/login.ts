// lib/intern-ai/auth/login.ts — 登录并存会话：授权码换子站 token，落库。

import {
  INTERN_AI_DISCOVERY_BASE,
  INTERN_AI_DISCOVERY_CLIENT_ID,
  internAiCredentials,
} from "../config.ts";
import { setSecret } from "../../store.ts";
import { InternAiError, classify } from "./errors.ts";
import { USER_AGENT, TIMEOUT_MS, readJson } from "./http.ts";
import { ssoAuthorizationCode, ssoLogin, type InternAiCaptcha } from "./sso.ts";
import { ssoUidFromToken } from "./token.ts";
import { accountId, loadSession, saveSession, storedAccount, type InternAiSession } from "./session.ts";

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
  const token = body?.data?.token;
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
