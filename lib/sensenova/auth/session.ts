// lib/sensenova/auth/session.ts — 会话与账号信息在数据库里的位置。
//
// 会话归 provider 所有：两个 SenseNova 账号各有各的会话，账号信息也一样。

import { readSession, writeSession } from "../../account/session.ts";
import { deleteSecret, getSecret } from "../../store/index.ts";
import { providerSecretId } from "../../platform/providers.ts";
// 数据库里那份会话的形状是旧版本留下的：读之前先收窄。
import { jsonObjectOf } from "../../dialect/json-value.ts";

/**
 * 会话在数据库里的名字。
 *
 * 会话归 provider 所有：两个 SenseNova 账号各有各的会话。
 */
export function sessionId(providerId = "sensenova"): string {
  return providerSecretId(providerId);
}

/**
 * 账号信息在数据库里的名字。
 *
 * 账号（账号密码与那把推理 key）也归 provider 所有。
 */
export function accountId(providerId = "sensenova"): string {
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
  /** 账号上的推理 key（新建的时候存下来，完整的值只出现一次）。 */
  apiKey?: string | null;
}

/**
 * 读这个 provider 的账号信息。
 *
 * 旧的那份也认：账号信息是在 provider 这件事之前存的，搬一次，别让人重新登。
 */
export function storedAccount(providerId = "sensenova"): StoredAccount | null {
  const stored = getSecret<StoredAccount>(accountId(providerId));
  if (stored) return stored;
  // 旧的那份是全局的，所以只有内置的那个 provider 认它。
  return null;
}

/**
 * OAuth2 换 token 时上游给的那一份。
 *
 * 标准的那几个字段：新的 access token、refresh token 与有效期。expires_in 没给
 * 的时候按一小时算。换成会话之后的样子是 SenseNovaSession。
 */
export interface OAuthTokenAnswer {
  access_token: string;
  refresh_token: string;
  expires_in?: number;
}

/** 这个会话长什么样。 */
export interface SenseNovaSession {
  /** 登录时发的 cookie（oauth2_authentication_session 那几个）。 */
  cookie: string;
  accessToken: string;
  refreshToken: string;
  /** access token 的到期时刻，毫秒。 */
  expiresAtMs: number;
  /** 拿到这个会话的时刻，毫秒。 */
  obtainedAtMs: number;
  /** 登录用的账号，只用来显示。 */
  username: string;
}

/** 会话还在不在。 */
/** 数据库里的会话。 */
export function loadSession(providerId = "sensenova"): SenseNovaSession | null {
  const valid = (raw: unknown): boolean => {
    const record = jsonObjectOf(raw);
    return Boolean(record?.accessToken) && Boolean(record?.refreshToken);
  };
  return readSession<SenseNovaSession>(sessionId(providerId), valid);
}

/** 存会话。 */
export function saveSession(session: SenseNovaSession, providerId = "sensenova"): void {
  writeSession(sessionId(providerId), session);
}

/** 忘掉会话：下一次调用会重新登录。 */
export function clearSession(providerId = "sensenova"): void {
  try {
    deleteSecret(sessionId(providerId));
  } catch {
    /* 没什么可清的了 */
  }
}
