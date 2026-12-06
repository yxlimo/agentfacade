// lib/minimax/oauth/shared.ts — the token-exchange plumbing the device flow and
// the refresh flow both speak: the form POST, the grant the upstream answers
// with, and the session that grant becomes.
import { AuthError } from "../../core/auth-error.ts";
import { DEFAULT_SCOPES } from "../../account/credential.ts";
import { AUDIENCE, CLIENT_ID, REGION } from "./endpoints.ts";
import type { Session } from "./session.ts";

export interface Grant {
  accessToken: string;
  refreshToken: string;
  tokenType: string;
  scopes: string[];
  expiresInSec: number;
  subject?: string;
  accountId?: string;
}

/**
 * Single-writer lock around a refresh. Two containers sharing the same volume would
 * otherwise rotate the refresh token twice and one of them would be logged out.
 */

export async function postForm(endpoint: string, values: Record<string, string>, signal?: AbortSignal) {
  const r = await fetch(endpoint, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams(values),
    signal,
  });
  const body = (await r.json().catch(() => undefined)) as Record<string, unknown> | undefined;
  const error = typeof body?.error === "string" ? body.error : undefined;
  return { ok: r.ok && !error, status: r.status, body: body ?? {}, error };
}

export function decodeJwtPayload(token: string): Record<string, unknown> | undefined {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return undefined;
  try {
    return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
}

/** Same validation the real client applies: Bearer, a real expiry, and the scope we asked for. */
export function parseGrant(body: Record<string, unknown>, previousRefreshToken?: string): Grant {
  const accessToken = typeof body.access_token === "string" ? body.access_token : "";
  const refreshToken = typeof body.refresh_token === "string" ? body.refresh_token : previousRefreshToken ?? "";
  const tokenType = typeof body.token_type === "string" ? body.token_type : "";
  const expiresInSec = typeof body.expires_in === "number" ? body.expires_in : 0;
  const claims = accessToken ? decodeJwtPayload(accessToken) : undefined;
  const rawScope = claims?.scope ?? claims?.scp ?? body.scope;
  const scopes = typeof rawScope === "string" ? rawScope.split(/\s+/).filter(Boolean) : [];

  if (!accessToken || !refreshToken || tokenType.toLowerCase() !== "bearer" || !expiresInSec) {
    throw new AuthError("invalid token response", `OAuth 服务端返回的 token 响应不完整。`, 502);
  }
  if (scopes.length > 0 && !scopes.includes(DEFAULT_SCOPES[0])) {
    throw new AuthError(
      `unexpected scope "${scopes.join(" ")}"`,
      `服务端给的 scope 不含 ${DEFAULT_SCOPES[0]}，这个会话用不了这个网关。`,
      502,
    );
  }

  return {
    accessToken,
    refreshToken,
    tokenType: "Bearer",
    scopes: scopes.length ? scopes : DEFAULT_SCOPES,
    expiresInSec,
    ...(typeof claims?.sub === "string" ? { subject: claims.sub } : {}),
    ...(typeof claims?.account_id === "string" ? { accountId: claims.account_id } : {}),
  };
}

export function sessionFromGrant(grant: Grant, previous?: Session | null): Session {
  const now = Date.now();
  return {
    schemaVersion: 1,
    clientId: CLIENT_ID,
    audience: AUDIENCE,
    scopes: grant.scopes,
    region: REGION,
    accessToken: grant.accessToken,
    refreshToken: grant.refreshToken,
    tokenType: grant.tokenType,
    expiresAtMs: now + grant.expiresInSec * 1000,
    generation: (previous?.generation ?? 0) + 1,
    loginAtMs: previous?.loginAtMs ?? now,
    refreshedAtMs: now,
    ...(grant.subject ? { subject: grant.subject } : {}),
    ...(grant.accountId ? { accountId: grant.accountId } : {}),
  };
}
