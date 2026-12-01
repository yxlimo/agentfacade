// lib/minimax/oauth/session.ts — the session record itself: where it is read
// from, written to, and how its absence is explained.
import { clearHint, hasTokens, readSession, writeSession } from "../../account/session.ts";
import { sessionId } from "./endpoints.ts";

/** What we persist. Field names follow the desktop app's record shape where they apply. */
export interface Session {
  schemaVersion: number;
  clientId: string;
  audience: string;
  scopes: string[];
  region: string;
  accessToken: string;
  refreshToken: string;
  tokenType: string;
  expiresAtMs: number;
  /** Our own counter, bumped on login and every refresh. */
  generation: number;
  loginAtMs: number;
  refreshedAtMs: number;
  subject?: string;
  accountId?: string;
}

/** Where the session used to live, while the migration is under way. */
export function loginHint(providerId = "minimax"): string {
  return `还没有登录。服务启动时会自己跑 device flow（把授权链接点一下就行），` +
    `${clearHint(sessionId(providerId))}（会打印一个授权链接）。` +
    `凭据之后每小时自动刷新。`;
}

/**
 * Read our own session without throwing.
 *
 * The legacy file is the **built-in** provider's session -- it is the one that
 * lived on disk before the credentials moved into the database. It belongs to
 * that provider alone: reading it for any other id would hand a second
 * provider the same account, and with it the same refresh token. One of them
 * refreshing would then break the other.
 */
export function loadSession(providerId = "minimax"): Session | null {
  return readSession<Session>(sessionId(providerId), hasTokens);
}

export function hasSession(providerId = "minimax"): boolean {
  return loadSession(providerId) !== null;
}

/** Atomic write, 0600 — this file is a credential, not configuration. */
export function saveSession(
  session: Session,
  providerId = "minimax",
  options: { force?: boolean } = {},
): boolean {
  return writeSession(sessionId(providerId), session, options);
}
