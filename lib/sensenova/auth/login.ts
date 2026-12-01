// lib/sensenova/auth/login.ts — 登录链：账号密码换一份会话，外加 PKCE 一对值与跳回地址里的取值。

import crypto from "node:crypto";
import {
  SENSENOVA_CLIENT_ID,
  SENSENOVA_IAM_BASE,
  SENSENOVA_PLATFORM_BASE,
  senseNovaCredentials,
} from "../config.ts";
import { setSecret } from "../../store/index.ts";
import { SenseNovaError, classify } from "./errors.ts";
import { CookieJar, TIMEOUT_MS, hop, readJson } from "./http.ts";
import { accountId, saveSession, storedAccount, type OAuthTokenAnswer, type SenseNovaSession } from "./session.ts";
// 上游的答复是什么形状由上游定：读字段前先收窄。
import { jsonObjectOf } from "../../dialect/json-value.ts";

/** 登录时发给身份服务的那份请求体。 */
export function loginBody(user: string, password: string, challenge: string): Record<string, unknown> {
  // is_encrypt=false：密码明文发。服务端两种都收，明文这条少一层依赖。
  return { username: user, password, challenge, is_encrypt: false };
}

/** 登录。用账号密码换一份会话，并把会话存进数据库。 */
export async function login(user?: string, password?: string, providerId = "sensenova"): Promise<SenseNovaSession> {
  const session = await loginSession(user, password, providerId);
  saveSession(session, providerId);
  return session;
}

/**
 * 换一份会话，不落库。
 *
 * 落库是登录链的 commit 那一件事（见 lib/account/login-flow.ts）：面板那条路登录成了
 * 才写会话，只写一次。自动登录那条路（lib/router/bootstrap.ts）自己写。
 *
 * `remember` 说的是密码留不留：面板那条路不留（下次要密码的时候再问一次），
 * 自动登录那条路留（不然 .env 不在了就登不上）。
 */
export async function loginSession(
  user?: string,
  password?: string,
  providerId = "sensenova",
  remember = true,
): Promise<SenseNovaSession> {
  const creds = senseNovaCredentials({ user, password }, storedAccount(providerId));
  if (!creds.user || !creds.password) {
    throw new SenseNovaError("config", "没有配置 SenseNova 的账号密码（SENSENOVA_USER / SENSENOVA_PASSWORD）", 500);
  }

  const { codeVerifier, codeChallenge } = pkcePair();
  const state = crypto.randomBytes(8).toString("hex");
  const cookies = new CookieJar();

  // 第 1 步：进 OAuth2 的门，门里给一个 login_challenge。
  const authUrl =
    `${SENSENOVA_PLATFORM_BASE}/oauth2/auth?response_type=code&client_id=${encodeURIComponent(SENSENOVA_CLIENT_ID)}` +
    `&code_challenge=${encodeURIComponent(codeChallenge)}&code_challenge_method=S256` +
    `&redirect_uri=${encodeURIComponent(SENSENOVA_PLATFORM_BASE)}` +
    `&scope=openid%20offline%20offline_access&state=${state}&lang=zh-CN`;
  const r1 = await hop(authUrl);
  cookies.remember(r1, authUrl);
  const firstLocation = r1.headers.get("location");
  if (!firstLocation) {
    throw new SenseNovaError("upstream", "登录失败：OAuth2 的入口没有给出跳转地址");
  }
  const challenge = loginChallengeFrom(firstLocation);
  if (!challenge) {
    throw new SenseNovaError("upstream", "登录失败：跳转地址里没有 login_challenge");
  }

  // 第 2 步：账号密码换一个「继续登录」的地址。
  const loginUrl = `${SENSENOVA_IAM_BASE}/iam/authn/v1/auth/nova/login`;
  const r2 = await fetch(loginUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(loginBody(creds.user, creds.password, challenge)),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body2 = await readJson(r2);
  const record = jsonObjectOf(body2);
  if (!r2.ok) {
    throw classify(r2.status, body2, "登录失败");
  }
  if (!record?.redirect) {
    throw new SenseNovaError("upstream", "登录失败：身份服务没有返回继续登录的地址");
  }

  // 第 3 步：跟着那个地址走完同意页，最后带着授权码回来。
  const code = await followToCode(String(record.redirect), cookies);
  if (!code) {
    throw new SenseNovaError("upstream", "登录失败：走完登录流程没有拿到授权码");
  }

  // 第 4 步：授权码换 token。
  const tokens = await exchangeCode(code, codeVerifier, state);
  const session: SenseNovaSession = {
    cookie: cookies.all(),
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresAtMs: Date.now() + Math.max(60, Number(tokens.expires_in ?? 3600)) * 1000,
    obtainedAtMs: Date.now(),
    username: creds.user,
  };
  // 账号密码也存一份：.env 不在了还能登录。面板那条路不留密码。
  const stored = storedAccount(providerId);
  setSecret(accountId(providerId), "account", {
    user: creds.user,
    password: remember ? creds.password : "",
    apiKey: stored?.apiKey ?? null,
  });
  return session;
}

/** 跟着登录的尾巴走到授权码出现为止。 */
async function followToCode(start: string, cookies: CookieJar): Promise<string> {
  let url = start;
  for (let step = 0; step < 8; step++) {
    const r = await hop(url, { headers: { Cookie: cookies.forUrl(url) } });
    cookies.remember(r, url);
    const location = r.headers.get("location");
    if (!location) {
      // 没有跳转就是走到了尽头：地址里带 code 就是成了。
      return codeFrom(url);
    }
    url = location;
    const code = codeFrom(url);
    if (code) return code;
  }
  return "";
}

/** 授权码换 token。 */
async function exchangeCode(code: string, codeVerifier: string, state: string): Promise<OAuthTokenAnswer> {
  const r = await fetch(`${SENSENOVA_PLATFORM_BASE}/oauth2/token`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: SENSENOVA_CLIENT_ID,
      code,
      redirect_uri: SENSENOVA_PLATFORM_BASE,
      code_verifier: codeVerifier,
      state,
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const body = await readJson<OAuthTokenAnswer>(r);
  if (!r.ok || !body?.access_token) {
    throw classify(r.status, body, "换 token 失败");
  }
  return body;
}

// —— 以下从 pkce.ts 并进来 ——

/** PKCE 的一对值。 */
export interface PkcePair {
  codeVerifier: string;
  codeChallenge: string;
}

/**
 * 造一对 PKCE 值。
 *
 * challenge 是 verifier 的 SHA-256，base64url（不是 base64：URL 里要能直接放）。
 */
export function pkcePair(): PkcePair {
  const codeVerifier = crypto.randomBytes(50).toString("base64url");
  const codeChallenge = crypto.createHash("sha256").update(codeVerifier).digest("base64url");
  return { codeVerifier, codeChallenge };
}

// —— 以下从 redirect.ts 并进来 ——

/** 从跳回来的地址里取出登录用的 challenge。 */
export function loginChallengeFrom(location: string): string {
  try {
    return new URL(location).searchParams.get("login_challenge") ?? "";
  } catch {
    return "";
  }
}

/** 从跳回来的地址里取出授权码。 */
export function codeFrom(location: string): string {
  try {
    return new URL(location).searchParams.get("code") ?? "";
  } catch {
    return "";
  }
}
