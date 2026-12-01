// lib/intern-ai/auth/session.ts — 会话与账号信息在数据库里的位置。
//
// 会话归 provider 所有：两个书生·端砚账号各有各的会话，账号信息也一样。

import { readSession, writeSession } from "../../account/session.ts";
import { deleteSecret, getSecret } from "../../store/index.ts";
import { providerSecretId } from "../../platform/providers.ts";
// 数据库里那份会话的形状是旧版本留下的：读之前先收窄。
import { jsonObjectOf } from "../../dialect/json-value.ts";

/**
 * 会话在数据库里的名字。
 *
 * 会话归 provider 所有：两个书生·端砚账号各有各的会话。
 */
export function sessionId(providerId = "intern-ai"): string {
  return providerSecretId(providerId);
}

/**
 * 账号信息在数据库里的名字。
 *
 * 账号（账号密码与那把推理 key）也归 provider 所有。
 */
export function accountId(providerId = "intern-ai"): string {
  return providerSecretId(providerId, "account");
}

/** 内置的那个 provider 的会话在数据库里的名字。 */
export const SESSION_ID = sessionId();

/** 内置的那个 provider 的账号信息在数据库里的名字。 */
export const ACCOUNT_ID = accountId();

/** 数据库里那份账号信息的样子。 */
export interface StoredAccount {
  user?: string;
  password?: string;
  /** 推理用的 key（用户自己填的）。 */
  discoveryKey?: string | null;
}

/**
 * 读这个 provider 的账号信息。
 *
 * 只有账号自己那一处：旧位置不再读——那会让删掉的账号转眼又带上旧的凭据。
 */
export function storedAccount(providerId = "intern-ai"): StoredAccount | null {
  return getSecret<StoredAccount>(accountId(providerId));
}

/** 存下来的会话。 */
export interface InternAiSession {
  /** 控制台接口认的 Bearer token（Discovery 子站发的）。 */
  token: string;
  /**
   * openxlab 账号的内部 id。
   *
   * 控制台的 cookie 头要带 `ssouid=<这个>`，key 列表那个接口认它。
   */
  ssoUid?: string;
  /** 拿到这个会话的时刻，毫秒。 */
  obtainedAtMs: number;
  /** 登录用的账号，只用来显示。 */
  username: string;
}

/** 会话还在不在。 */
/** 数据库里的会话。 */
export function loadSession(providerId = "intern-ai"): InternAiSession | null {
  // 旧记录里那个按子站分的数组不再读：里面还存着已经不用的 Chat token，
  // 也不会被任何接口用到。读不出来就当没登录，重新贴一次 token 就行。
  const valid = (raw: unknown): boolean => Boolean(jsonObjectOf(raw)?.token);
  const session = readSession<InternAiSession>(sessionId(providerId), valid);
  return session;
}

/** 存会话。 */
export function saveSession(session: InternAiSession, providerId = "intern-ai"): void {
  writeSession(sessionId(providerId), session);
}

/** 忘掉会话：下一次调用会重新登录。 */
export function clearSession(providerId = "intern-ai"): void {
  try {
    deleteSecret(sessionId(providerId));
  } catch {
    /* 没什么可清的了 */
  }
}
