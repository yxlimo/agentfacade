// lib/intern-ai/auth/sso.ts — openxlab（SSO）这一段：公钥、账号密码、授权码。
//
// 人机校验的三个值由外部传进来：平台服务端强制要它们，带一个假的也回 B0501。

import { INTERN_AI_SSO_API_BASE, INTERN_AI_SSO_BASE, INTERN_AI_TOKEN_COOKIE } from "../config.ts";
import { InternAiError, classify } from "./errors.ts";
import { USER_AGENT, TIMEOUT_MS, readJson } from "./http.ts";
import { cookieHeader } from "./cookies.ts";
import { encryptSecret, pemFromRawPublicKey } from "./crypto.ts";

/**
 * 人机校验的三个头。
 *
 * 页面上的「确认您不是机器人」过一次以后，浏览器里就有这三个值。它们是
 * 一次性的：跟账号密码绑在一起用一次就作废。
 */
export interface InternAiCaptcha {
  /** 校验通过的凭证。 */
  captchaVerifyParam: string;
  /** 场景 id。 */
  sceneId: string;
  /** 前缀。 */
  prefix: string;
}

/** 登录时发给身份服务的那份请求体。 */
export function loginBody(account: string, encrypted: string): Record<string, unknown> {
  // type：1 = 邮箱，2 = 手机号。平台按账号里有没有 @ 来分。
  return {
    account,
    password: encrypted,
    type: account.includes("@") ? "1" : "2",
    autoLogin: true,
  };
}

/** 人机校验的三个头。没给就一个都不带（服务端会回 B0501）。 */
export function captchaHeaders(captcha?: InternAiCaptcha): Record<string, string> {
  if (!captcha) return {};
  return {
    captchaVerifyParam: captcha.captchaVerifyParam,
    sceneId: captcha.sceneId,
    prefix: captcha.prefix,
  };
}

/** 拿登录用的 RSA 公钥。 */
export async function ssoPublicKey(): Promise<string> {
  const r = await fetch(`${INTERN_AI_SSO_API_BASE}/api/v1/cipher/getPubKey`, {
    method: "POST",
    headers: { "content-type": "application/json", Accept: "application/json", "User-Agent": USER_AGENT },
    body: JSON.stringify({ type: "login", from: "browser" }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await readJson(r);
  const raw = body?.data?.pubKey;
  if (!r.ok || !raw) {
    throw classify(r.status, body, "取登录公钥失败");
  }
  return pemFromRawPublicKey(String(raw));
}

/**
 * 账号密码换 SSO 会话。
 *
 * 回答里带的是 SSO 的会话 cookie（`uaa-token`），不是子站的 token。这一步
 * 要人机校验；`captcha` 没给的话，平台会回 B0501，错误里写清楚了。
 */
export async function ssoLogin(
  account: string,
  password: string,
  captcha?: InternAiCaptcha,
): Promise<string> {
  const pubKey = await ssoPublicKey();
  const encrypted = encryptSecret(pubKey, account, password);
  const r = await fetch(`${INTERN_AI_SSO_API_BASE}/api/v1/login/byAccount`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      Accept: "application/json",
      "User-Agent": USER_AGENT,
      Origin: INTERN_AI_SSO_BASE,
      Referer: `${INTERN_AI_SSO_BASE}/login`,
      ...captchaHeaders(captcha),
    },
    body: JSON.stringify(loginBody(account, encrypted)),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await readJson(r);
  if (!r.ok || body?.success === false || !body?.success) {
    throw classify(r.status, body, "登录失败");
  }
  const cookie = cookieHeader(r.headers.getSetCookie?.() ?? []);
  if (!cookie.includes(`${INTERN_AI_TOKEN_COOKIE}=`)) {
    throw new InternAiError("upstream", "登录失败：平台没有发回会话 cookie");
  }
  return cookie;
}

/**
 * 换一个应用授权码。
 *
 * 这一步在 SSO 的 /oauth 页面上做：页面上有 `uaa-token` cookie 就调这个接口，
 * 拿到 code，然后跳回应用并把 code 拼在地址后面。这里直接把中间那步抄过来。
 *
 * 回答是 {code: "uaa::code::…", subCallback: "<跳回去的地址>"}。
 * subCallback 是 SSO 算好的回跳地址（拿它拼 code 就是浏览器那条路）。
 */
export async function ssoAuthorizationCode(cookie: string, clientId: string): Promise<string> {
  const r = await fetch(`${INTERN_AI_SSO_API_BASE}/api/v1/internal/auth`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      Accept: "application/json",
      "User-Agent": USER_AGENT,
      Cookie: cookie,
      Origin: INTERN_AI_SSO_BASE,
      Referer: `${INTERN_AI_SSO_BASE}/oauth`,
    },
    body: JSON.stringify({ clientId }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await readJson(r);
  const code = body?.data?.code ?? body?.code;
  if (!r.ok || !code || code === 0) {
    throw classify(r.status, body, "换授权码失败");
  }
  return String(code);
}
