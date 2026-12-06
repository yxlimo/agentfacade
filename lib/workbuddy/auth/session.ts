import { AuthError } from "../../core/auth-error.ts";
import type { Credential } from "../../account/credential.ts";
import { clearHint, hasTokens, readSession, toCredential as credentialFromSession, writeSession } from "../../account/session.ts";
import { provider, providerSecretId } from "../../platform/providers.ts";
import { getSecret } from "../../store/index.ts";
import { dataDir as sharedDataDir } from "../../core/paths.ts";
import type { WorkBuddyRegion } from "./endpoints.ts";
import { WARN_MS } from "./shared.ts";
import type { Json } from "../../core/json.ts";

export interface WorkBuddySession {
  accessToken: string;
  refreshToken: string;
  /** Account id: the `sub` claim of the access token. */
  uid: string;
  nickname: string;
  /** The domain this account belongs to; also the host we talk to. */
  domain: string;
  /** 企业账号才有；个人账号没有这一段。 */
  enterpriseId?: string;
  region: WorkBuddyRegion;
  generation: number;
  expiresAtMs: number;
  refreshExpiresAtMs: number;
  loginAtMs: number;
  refreshedAtMs: number;
}

export function dataDir(): string {
  return sharedDataDir();
}

/**
 * Where the session lives in the database.
 *
 * The session belongs to the provider, not to the region: two WorkBuddy
 * accounts are two providers, each with its own session.
 */
export function sessionId(providerId = "workbuddy-cn"): string {
  return providerSecretId(providerId);
}

/** Where the session used to live, while the migration is under way. */
/** The session used to live here, one id per region. */
function legacySessionId(region: WorkBuddyRegion): string {
  return `session:workbuddy:${region}`;
}

/**
 * Which region a row's `region` field says.
 *
 * A row that says nothing is China, the region that was there first. Kept
 * separate from `regionOf` so a caller that already holds the row (the kind's
 * `baseUrl`) does not have to look it up again — and so a row that is not in
 * the table yet still answers with its own region.
 */
export function regionFrom(region: string | undefined): WorkBuddyRegion {
  return region === "global" ? "global" : "cn";
}

/**
 * Which region a provider talks to.
 *
 * The region picks the endpoints; the provider id picks the credential. The
 * region comes from the account row, so one account is one region; a row that
 * says nothing is China, the region that was there first.
 */
export function regionOf(providerId = "workbuddy-cn"): WorkBuddyRegion {
  return regionFrom(provider(providerId)?.region);
}

export function loginHint(providerId = "workbuddy-cn"): string {
  const region = regionOf(providerId);
  return (
    `还没有登录 WorkBuddy（${region} 区域）。服务启动时会自己发起登录（把授权链接点一下就行），` +
    `也可以${clearHint(sessionId(providerId))}。` +
    `凭据之后自动刷新。`
  );
}

export function loadSession(providerId = "workbuddy-cn"): WorkBuddySession | null {
  const region = regionOf(providerId);
  const session = readSession<WorkBuddySession>(sessionId(providerId), hasTokens);
  if (session) return session;
  // The session used to be stored per region: take it over once, so nobody has
  // to log in again because of the move. That old copy was global, so only the
  // built-in provider takes it over.
  const legacy = providerId === "workbuddy-cn" ? getSecret<WorkBuddySession>(legacySessionId(region)) : null;
  if (!legacy || !hasTokens(legacy)) return null;
  saveSession(legacy, providerId, { force: true });
  return legacy;
}

export function hasSession(providerId = "workbuddy-cn"): boolean {
  return loadSession(providerId) !== null;
}

/** Atomic write, 0600 — this file is a credential, not configuration. */
export function saveSession(
  session: WorkBuddySession,
  providerId = "workbuddy-cn",
  options: { force?: boolean } = {},
): boolean {
  return writeSession(sessionId(providerId), session, options);
}

/** The `sub` claim of a JWT, without verifying the signature. */
export function jwtUid(token: string): string {
  try {
    const segment = token.split(".")[1];
    if (!segment) return "";
    const json = Buffer.from(segment.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    return String(JSON.parse(json).sub ?? "");
  } catch {
    return "";
  }
}

export function jwtExp(token: string): number {
  try {
    const segment = token.split(".")[1];
    if (!segment) return 0;
    const json = Buffer.from(segment.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    return Math.floor(Number(JSON.parse(json).exp ?? 0) * 1000);
  } catch {
    return 0;
  }
}

/** Upstream timestamps are seconds or milliseconds; normalise to milliseconds. */
export function normalizeEpoch(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n > 1e11 ? Math.floor(n) : Math.floor(n * 1000);
}

/**
 * The refreshed session, from what the platform answered.
 *
 * The answer keeps the shape of the login: the token is in `data.data` (or in
 * `data`).
 */
export function workbuddySessionFrom(body: Json | null, session: WorkBuddySession): WorkBuddySession {
  const data = body?.data?.data ?? body?.data ?? {};
  const token = String(data.accessToken ?? "");
  if (!token) {
    throw new AuthError(
      "refresh returned no token",
      `WorkBuddy 刷新没有返回 token：${JSON.stringify(body).slice(0, 200)}`,
      503,
    );
  }

  const now = Date.now();
  return {
    ...session,
    accessToken: token,
    refreshToken: String(data.refreshToken ?? session.refreshToken),
    generation: session.generation + 1,
    expiresAtMs: jwtExp(token) || session.expiresAtMs,
    refreshExpiresAtMs: normalizeEpoch(data.refreshExpiresAt) || session.refreshExpiresAtMs,
    refreshedAtMs: now,
  };
}

export function toCredential(session: WorkBuddySession, providerId: string): Credential {
  return credentialFromSession(session, {
    source: sessionId(providerId),
    owner: "oauth",
    warnMs: WARN_MS,
    clientId: "workbuddy-cli",
    audience: "workbuddy",
    region: session.region,
  });
}
