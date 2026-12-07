// lib/qoder/auth/login.ts — the login: the device flow and the chain that drives it.

import { log } from "../../core/log.ts";
import { authLog } from "../../account/auth-log.ts";
import { tokenFingerprint } from "../../account/token-fingerprint.ts";
import { providerSecretId } from "../../platform/providers.ts";
import type { LoginContext, LoginFlow, LoginTicket, PollResult } from "../../account/login-flow.ts";
import { CLIENT_ID, POLL_INTERVAL_MS, POLL_TIMEOUT_MS } from "./endpoints.ts";
import { buildDeviceAuthorization, pollDeviceToken, pollDeviceTokenOnce, type DeviceAuthorization } from "./device.ts";
import { dataDir, regionOf, saveSession, sessionId, type QoderSession } from "./session.ts";
export async function login(providerId = "qoder"): Promise<QoderSession> {
  const region = regionOf(providerId);
  const auth = buildDeviceAuthorization(providerId);
  log.info("");
  log.info(`  region: ${region}  client_id: ${CLIENT_ID}`);
  log.info(`  open in a browser: ${auth.authUrl}`);
  log.info(`  (waiting for approval, up to ${Math.round(POLL_TIMEOUT_MS / 60000)} min)`);
  log.info("");
  const session = await pollDeviceToken(auth, providerId);
  saveSession(session, providerId, { force: true });
  log.info(`  logged in: generation ${session.generation}, token good for ${Math.round(session.expiresAtMs / 1000 - Date.now() / 1000)}s`);
  log.info(`  saved to the database (${sessionId(providerId)})`);
  authLog(
    dataDir(),
    `qoder ${region} login ok`,
    `generation ${session.generation}, access ${tokenFingerprint(session.accessToken)}, ` +
      `refresh ${tokenFingerprint(session.refreshToken)}, ` +
      `${Math.round(session.expiresAtMs / 1000 - Date.now() / 1000)}s left`,
  );
  log.info("  later refreshes are automatic — nothing else to do.");
  return session;
}

/* ------------------------------------------------------------------ *
 * 登录链
 * ------------------------------------------------------------------ */

/**
 * Qoder 的登录链，登记给 lib/account/login-flow.ts。
 *
 * 与别家不同的地方有两处：挑战与 nonce 是本地算的（上游没有 device code
 * 端点），所以「开始」这一段不用问上游；轮询时上游用 404 说「用户还没点」，
 * 那是等待，不是失败。
 */
export const qoderLoginFlow: LoginFlow<QoderSession> = {
  method: "device",
  label: "qoder",
  timeoutMs: POLL_TIMEOUT_MS,
  pollIntervalMs: POLL_INTERVAL_MS,
  begin: async (ctx: LoginContext): Promise<LoginTicket> => {
    const auth = buildDeviceAuthorization(ctx.accountId);
    return {
      method: "device",
      authorizationUrl: auth.authUrl,
      // Qoder 没有大字码：挑战本身就是那个码。
      userCode: "",
      expiresAtMs: auth.expiresAtMs,
      message: "请在浏览器中打开上方链接，选择账号并完成授权，之后此处会自动显示为已登录。",
      // The half-credential travels as it is: the row the panel stores keeps
      // the old shape, so a login that was still waiting survives a restart.
      state: { auth },
    };
  },
  poll: async (ctx: LoginContext, ticket: LoginTicket): Promise<PollResult<QoderSession>> => {
    const auth = ticket.state.auth as DeviceAuthorization;
    const r = await pollDeviceTokenOnce(auth, ctx.accountId);
    if (r.state === "approved") return { state: "approved", session: r.session };
    if (r.state === "failed") return { state: "failed", message: r.message };
    if (r.state === "expired") return { state: "expired", message: r.message };
    return { state: "pending" };
  },
  // The session is stored here: this is the one moment a login finishes, so
  // it may overwrite the older one.
  commit: (ctx: LoginContext, session: QoderSession) => {
    saveSession(session, ctx.accountId, { force: true });
    return providerSecretId(ctx.accountId);
  },
};
