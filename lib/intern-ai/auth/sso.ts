// lib/intern-ai/auth/sso.ts — openxlab（SSO）这一段：公钥、账号密码、授权码，外加密码加密与 token 的读取。

import crypto from "node:crypto";
import { INTERN_AI_SSO_API_BASE, INTERN_AI_SSO_BASE, INTERN_AI_TOKEN_COOKIE } from "../config.ts";
import { InternAiError, classify } from "./errors.ts";
import { USER_AGENT, TIMEOUT_MS, cookieHeader, readJson } from "./http.ts";
// 上游的答复是什么形状由上游定：读字段前先收窄。
import { jsonObjectOf } from "../../dialect/json-value.ts";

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
  const raw = jsonObjectOf(jsonObjectOf(body)?.data)?.pubKey;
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
  const record = jsonObjectOf(body);
  if (!r.ok || record?.success === false || !record?.success) {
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
  const record = jsonObjectOf(body);
  const code = jsonObjectOf(record?.data)?.code ?? record?.code;
  if (!r.ok || !code || code === 0) {
    throw classify(r.status, body, "换授权码失败");
  }
  return String(code);
}

// —— 以下从 crypto.ts 并进来 ——

/**
 * 把服务端的裸 base64 公钥包成 PEM。
 *
 * 服务端给的是 DER 的 base64（1024 位 RSA），不是 PEM。Node 的 crypto 只认
 * PEM，所以这里补上头尾。JSEncrypt 那一版是自己补的。
 */
export function pemFromRawPublicKey(raw: string): string {
  const body = raw.trim();
  if (body.includes("BEGIN")) return body;
  return `-----BEGIN PUBLIC KEY-----\n${body.replace(/(.{64})/g, "$1\n").trim()}\n-----END PUBLIC KEY-----`;
}

/**
 * 加密密码。
 *
 * 平台的做法是 RSA(PKCS#1 v1.5) 加密 `{账号}||{密码}{unix 秒}`，base64。
 * 账号也一起加密，是为了不把手机号明文发出去。
 *
 * 时间戳在里面，是服务端用来做时效校验的。
 */
export function encryptSecret(pubKeyPem: string, account: string, secret: string, nowMs = Date.now()): string {
  const plain = `${account}||${secret}${Math.floor(nowMs / 1000)}`;
  return crypto
    .publicEncrypt({ key: pubKeyPem, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.from(plain))
    .toString("base64");
}

// —— 以下从 token.ts 并进来 ——

/**
 * 从 token 里读出账号的内部 id。
 *
 * token 是 JWT（HS512），载荷里的 jti 就是 openxlab 账号 id。控制台的 cookie
 * 头要带 `ssouid=<它>`，所以登录的时候顺手取出来存着。
 *
 * 只解不验：这里只是取一个 id，不是拿它当凭据用。签名是平台自己的密钥签的，
 * 我们没有那个密钥，也不需要。
 */
export function ssoUidFromToken(token: string): string {
  const parts = token.split(".");
  if (parts.length < 2) return "";
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
    return String(payload?.jti ?? "");
  } catch {
    return "";
  }
}

/**
 * token 什么时候到期。
 *
 * 同样是 JWT 载荷里的 exp（unix 秒）。账号是「14 天内免登录」，所以 token 的
 * 有效期是 14 天。
 */
export function tokenExpiryMs(token: string): number {
  const parts = token.split(".");
  if (parts.length < 2) return 0;
  try {
    const payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
    return Number(payload?.exp ?? 0) * 1000;
  } catch {
    return 0;
  }
}
