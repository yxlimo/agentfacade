// lib/minimax/oauth/device.ts — RFC 8628 device flow, same shape as the real
// client. Works from plain HTTP.
import { createHash, randomBytes } from "node:crypto";
import { AuthError } from "../../account/credential.ts";
import { AUDIENCE, CLIENT_ID, DEVICE_GRANT, ORIGIN, SCOPES } from "./endpoints.ts";
import { parseGrant, postForm, sessionFromGrant } from "./shared.ts";
import type { Session } from "./session.ts";

export interface DeviceAuthorization {
  deviceCode: string;
  codeVerifier: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  expiresInSec: number;
  intervalSec: number;
  /** Some deployments return only a user_code; then polling sends it under that name. */
  pollingParameter?: "device_code" | "user_code";
}

/** RFC 8628 device flow, same shape as the real client. Works from plain HTTP. */
export async function startDeviceAuthorization(): Promise<DeviceAuthorization> {
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
  const r = await postForm(`${ORIGIN}/oauth2/device/code`, {
    client_id: CLIENT_ID,
    scope: SCOPES.join(" "),
    audience: AUDIENCE,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  });
  if (!r.ok) throw new AuthError(`device code failed (${r.error ?? `HTTP ${r.status}`})`, "拿不到 device code。", 502);

  const body = r.body;
  const userCode = typeof body.user_code === "string" ? body.user_code : "";
  const deviceCode = typeof body.device_code === "string" ? body.device_code : userCode;
  const verificationUri =
    (typeof body.verification_uri === "string" ? body.verification_uri : "") ||
    (typeof body.verification_url === "string" ? body.verification_url : "");
  const expiresInSec = typeof body.expires_in === "number" ? body.expires_in : 300;
  const intervalSec = typeof body.interval === "number" ? body.interval : 5;
  if (!deviceCode || !userCode || !verificationUri) {
    throw new AuthError("invalid device authorization response", "device code 响应格式不对。", 502);
  }
  return {
    deviceCode,
    codeVerifier,
    userCode,
    verificationUri,
    ...(typeof body.verification_uri_complete === "string" ? { verificationUriComplete: body.verification_uri_complete } : {}),
    expiresInSec,
    intervalSec,
    ...(deviceCode === userCode ? { pollingParameter: "user_code" as const } : {}),
  };
}

/** What one question to the upstream can answer. */
export type DevicePoll =
  | { state: "pending" }
  | { state: "slow_down" }
  | { state: "approved"; session: Session }
  | { state: "denied"; message: string }
  | { state: "expired"; message: string };

/**
 * Ask the upstream once: has the browser approved this device code yet?
 *
 * The waiting belongs to the caller (lib/account/login-flow.ts drives it with a
 * rhythm and a window); here we only answer what the upstream said.
 */
export async function pollDeviceTokenOnce(auth: DeviceAuthorization): Promise<DevicePoll> {
  const r = await postForm(`${ORIGIN}/oauth2/token`, {
    grant_type: DEVICE_GRANT,
    ...(auth.pollingParameter === "user_code" ? { user_code: auth.userCode } : { device_code: auth.deviceCode }),
    client_id: CLIENT_ID,
    code_verifier: auth.codeVerifier,
  });
  const status = typeof r.body.status === "string" ? r.body.status : "";
  if (r.ok && status === "pending") return { state: "pending" };
  if (r.ok && status === "slow_down") return { state: "slow_down" };
  if (r.ok && (status === "denied" || status === "access_denied")) {
    return { state: "denied", message: "授权被拒绝或在浏览器里取消了。" };
  }
  if (r.ok && (status === "expired" || status === "expired_token")) {
    return { state: "expired", message: "device code 已超时，请重新发起登录。" };
  }
  if (r.ok) return { state: "approved", session: sessionFromGrant(parseGrant(r.body)) };
  if (r.error === "authorization_pending") return { state: "pending" };
  if (r.error === "slow_down") return { state: "slow_down" };
  throw new AuthError(r.error ?? "device_authorization_failed", `轮询被服务端拒绝（${r.error ?? `HTTP ${r.status}`}）。`, 502);
}

/** Poll until the browser approval lands, then persist the session. */
export async function pollDeviceToken(auth: DeviceAuthorization): Promise<Session> {
  const deadline = Date.now() + auth.expiresInSec * 1000;
  let intervalMs = auth.intervalSec * 1000;
  while (Date.now() < deadline) {
    const r = await pollDeviceTokenOnce(auth);
    if (r.state === "approved") return r.session;
    if (r.state === "denied") throw new AuthError("access_denied", r.message, 503);
    if (r.state === "expired") throw new AuthError("expired_token", r.message, 503);
    if (r.state === "slow_down") {
      intervalMs += 5000;
      await new Promise((res) => setTimeout(res, intervalMs));
      continue;
    }
    await new Promise((res) => setTimeout(res, intervalMs));
  }
  throw new AuthError("expired_token", "device code 已超时，请重新发起登录。", 503);
}
