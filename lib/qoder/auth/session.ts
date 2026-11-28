// lib/qoder/auth/session.ts — where the Qoder session lives.
//
// The session belongs to the provider, not to the region: two Qoder China
// accounts are two providers, each with its own session.

import { clearHint, hasTokens, readSession, writeSession } from "../../session.ts";
import { dataDir as sharedDataDir } from "../../paths.ts";
import { provider, providerSecretId } from "../../providers.ts";
import { REGION, type QoderRegion } from "./endpoints.ts";
export interface QoderSession {
  schemaVersion: number;
  region: QoderRegion;
  clientId: string;
  /** `dt-` prefixed. */
  accessToken: string;
  /** `drt-` prefixed, rotates on every refresh. */
  refreshToken: string;
  userId: string;
  expiresAtMs: number;
  refreshExpiresAtMs: number;
  /** Machine identity — the refresh endpoint expects these back. */
  machineId: string;
  machineToken: string;
  machineType: string;
  generation: number;
  loginAtMs: number;
  refreshedAtMs: number;
}

export function dataDir(): string {
  return sharedDataDir();
}

/**
 * Where the session lives in the database.
 *
 * The session belongs to the provider, not to the region: two Qoder China
 * accounts are two providers, each with its own session.
 */
export function sessionId(providerId = "qoder"): string {
  return providerSecretId(providerId);
}

/** Where the session used to live, while the migration is under way. */
export function loginHint(providerId = "qoder"): string {
  const region = regionOf(providerId);
  return (
    `还没有登录 Qoder（${region} 区域）。服务启动时会自己跑 device flow（把授权链接点一下就行），` +
    `${clearHint(sessionId(providerId))}（会打印一个授权链接）。` +
    `凭据之后自动刷新。`
  );
}

export function loadSession(providerId = "qoder"): QoderSession | null {
  const region = regionOf(providerId);
  return readSession<QoderSession>(sessionId(providerId), hasTokens);
}

export function hasSession(providerId = "qoder"): boolean {
  return loadSession(providerId) !== null;
}

/**
 * Which region a provider talks to.
 *
 * The region picks the endpoints; the provider id picks the credential. Two
 * providers of the same kind can sit in different regions.
 */
export function regionOf(providerId = "qoder"): QoderRegion {
  const row = provider(providerId);
  const region = row?.region;
  return region === "cn" || region === "global" ? region : REGION;
}

/** Atomic write, 0600 — this file is a credential, not configuration. */
export function saveSession(
  session: QoderSession,
  providerId = "qoder",
  options: { force?: boolean } = {},
): boolean {
  return writeSession(sessionId(providerId), session, options);
}

