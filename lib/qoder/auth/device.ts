// lib/qoder/auth/device.ts — the machine identity and the device-code flow.
//
// The challenge and the nonce are computed here, exactly as the CLI does it:
// there is no server-side device code. A 404 from the poll endpoint means "the
// user has not approved yet" — it is a wait, not an error.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { AuthError } from "../../account/credential.ts";
import { deriveDeviceIdentity, deviceSalt, type DeviceIdentity } from "../../upstream/device-identity.ts";
import { CLIENT_ID, ENDPOINTS, POLL_INTERVAL_MS, POLL_TIMEOUT_MS, REGION, USER_AGENT } from "./endpoints.ts";
import { dataDir, loadSession, regionOf, type QoderSession } from "./session.ts";
import type { Json } from "../../core/json.ts";
/** The CLI keeps one machine identity per install and sends it back on refresh. */
export function newMachineIdentity(): { machineId: string; machineToken: string; machineType: string } {
  const machineId = randomUUID();
  const seed = (randomUUID() + randomUUID()).slice(0, 50);
  return {
    machineId,
    machineToken: Buffer.from(seed, "utf8").toString("base64url"),
    machineType: randomUUID().replace(/-/g, "").slice(0, 18),
  };
}

/**
 * The fingerprint of the account: derived from its id, so the account always
 * looks like the same machine and no two accounts look like the same one.
 *
 * The identity that was stored at login time is not used — that one was random,
 * and it would drift with every login.
 */
export function deviceIdentity(providerId = "qoder"): DeviceIdentity | null {
  const session = loadSession(providerId);
  if (!session?.userId) return null;
  return deriveDeviceIdentity(session.userId, deviceSalt(dataDir()));
}

/** The grant response uses `token` / `refresh_token`, not the OAuth `access_token`. */
export function parseGrant(body: Json | undefined, previous?: QoderSession | null): QoderSession {
  // The login answers `token`, the refresh answers `device_token` — same thing.
  const accessToken =
    typeof body?.token === "string" ? body.token : typeof body?.device_token === "string" ? body.device_token : "";
  const refreshToken = typeof body?.refresh_token === "string" ? body.refresh_token : previous?.refreshToken ?? "";
  const userId = typeof body?.user_id === "string" ? body.user_id : previous?.userId ?? "";

  // `expires_at` is an ISO timestamp; `expire_time` is a relative number of seconds.
  let expiresAtMs = 0;
  if (typeof body?.expires_at === "string") expiresAtMs = Date.parse(body.expires_at);
  if (!expiresAtMs && typeof body?.expire_time === "number") expiresAtMs = Date.now() + body.expire_time * 1000;
  if (!expiresAtMs && previous) expiresAtMs = previous.expiresAtMs;

  let refreshExpiresAtMs = 0;
  if (typeof body?.refresh_token_expires_at === "string") refreshExpiresAtMs = Date.parse(body.refresh_token_expires_at);
  if (!refreshExpiresAtMs && typeof body?.refresh_token_expire_time === "number") {
    refreshExpiresAtMs = Date.now() + body.refresh_token_expire_time * 1000;
  }
  if (!refreshExpiresAtMs && previous) refreshExpiresAtMs = previous.refreshExpiresAtMs;

  if (!accessToken || !refreshToken || !expiresAtMs) {
    throw new AuthError("invalid token response", "Qoder 返回的 token 响应不完整。", 502);
  }

  const now = Date.now();
  const machine = previous
    ? { machineId: previous.machineId, machineToken: previous.machineToken, machineType: previous.machineType }
    : newMachineIdentity();

  return {
    schemaVersion: 1,
    region: previous?.region ?? REGION,
    clientId: CLIENT_ID,
    accessToken,
    refreshToken,
    userId,
    expiresAtMs,
    refreshExpiresAtMs,
    ...machine,
    generation: (previous?.generation ?? 0) + 1,
    loginAtMs: previous?.loginAtMs ?? now,
    refreshedAtMs: now,
  };
}

export interface DeviceAuthorization {
  verifier: string;
  challenge: string;
  nonce: string;
  machineId: string;
  machineToken: string;
  machineType: string;
  authUrl: string;
  expiresAtMs: number;
}

/**
 * Build the authorization URL. There is no server-side device code: the challenge is
 * computed here, exactly as the CLI does it.
 */
export function buildDeviceAuthorization(providerId = "qoder"): DeviceAuthorization {
  const region = regionOf(providerId);
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier, "ascii").digest("base64url");
  const nonce = randomUUID();
  // A login for an account that is already known reuses that account's
  // fingerprint, so the upstream does not see a new device. A first login has
  // no account id to derive from yet, so it gets a fresh one.
  const machine = deviceIdentity(providerId) ?? newMachineIdentity();
  const params = new URLSearchParams({
    challenge,
    challenge_method: "S256",
    nonce,
    machine_id: machine.machineId,
    client_id: CLIENT_ID,
  });
  params.set("machine_token", machine.machineToken);
  return {
    verifier,
    challenge,
    nonce,
    ...machine,
    authUrl: `${ENDPOINTS[region].site}/device/selectAccounts?${params.toString()}`,
    expiresAtMs: Date.now() + POLL_TIMEOUT_MS,
  };
}

/** What one question to the upstream says. */
export type DevicePoll =
  | { state: "pending" }
  | { state: "approved"; session: QoderSession }
  | { state: "failed"; message: string; code: string; httpStatus: number }
  | { state: "expired"; message: string };

/**
 * Ask the upstream once: has the browser approved this device flow yet?
 *
 * The waiting belongs to the caller (lib/account/login-flow.ts drives it with a rhythm
 * and a window); here we only answer what the upstream said.
 *
 * A 404 is the upstream's way of saying "the user has not approved yet" -- it
 * is a wait, not an error. That is the one thing about this flow that differs
 * from every other platform, so it stays visible here.
 */
export async function pollDeviceTokenOnce(auth: DeviceAuthorization, providerId = "qoder"): Promise<DevicePoll> {
  const region = regionOf(providerId);
  if (Date.now() >= auth.expiresAtMs) {
    return { state: "expired", message: "授权超时，请重新发起登录。" };
  }
  const url =
    `${ENDPOINTS[region].openapi}/api/v1/deviceToken/poll?` +
    new URLSearchParams({ nonce: auth.nonce, verifier: auth.verifier, challenge_method: "S256" });

  let r: Response;
  try {
    r = await fetch(url, { headers: { Accept: "application/json", "User-Agent": USER_AGENT } });
  } catch {
    // The network hiccuped; the caller asks again.
    return { state: "pending" };
  }
  if (r.status === 404) {
    // Designed-in "still waiting for the user to approve".
    return { state: "pending" };
  }
  if (!r.ok) {
    const body = await r.json().catch(() => undefined);
    const code = body?.errorCode ?? body?.code ?? `HTTP ${r.status}`;
    return {
      state: "failed",
      code: `device poll failed (${code})`,
      message: `轮询授权结果被服务端拒绝（${code}）。`,
      httpStatus: 502,
    };
  }
  const body = await r.json();
  if (body?.token) {
    // The machine identity comes from the authorization step and must survive into
    // the stored session, so the refresh call can send it back.
    // SAFETY: parseGrant only reads the fields it needs from `previous` (the
    // machine identity and the region); the rest of the session is filled in
    // by the grant itself.
    const previous = {
      region,
      clientId: CLIENT_ID,
      machineId: auth.machineId,
      machineToken: auth.machineToken,
      machineType: auth.machineType,
    } as unknown as QoderSession;
    return { state: "approved", session: parseGrant(body, previous) };
  }
  return { state: "pending" };
}

/** Poll until the browser approval lands, then persist the session. */
export async function pollDeviceToken(auth: DeviceAuthorization, providerId = "qoder"): Promise<QoderSession> {
  const deadline = Math.min(auth.expiresAtMs, Date.now() + POLL_TIMEOUT_MS);
  while (Date.now() < deadline) {
    const r = await pollDeviceTokenOnce(auth, providerId);
    if (r.state === "approved") return r.session;
    if (r.state === "failed") throw new AuthError(r.code, r.message, r.httpStatus);
    if (r.state === "expired") throw new AuthError("expired_token", r.message, 503);
    await new Promise((res) => setTimeout(res, POLL_INTERVAL_MS));
  }
  throw new AuthError("expired_token", "授权超时，请重新发起登录。", 503);
}

