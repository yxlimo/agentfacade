// lib/minimax/oauth/login.ts — the browser login, and the login flow the panel
// drives (the composition root registers it for the `minimax` kind).
import { log } from "../../core/log.ts";
import { authLog } from "../../account/auth-log.ts";
import { tokenFingerprint } from "../../account/token-fingerprint.ts";
import { providerSecretId } from "../../platform/providers.ts";
import type { LoginContext, LoginFlow, LoginTicket, PollResult } from "../../account/login-flow.ts";
import { AUDIENCE, CLIENT_ID, DEVICE_POLL_INTERVAL_MS, DEVICE_POLL_TIMEOUT_MS, SCOPES, dataDir, sessionId } from "./endpoints.ts";
import { pollDeviceToken, pollDeviceTokenOnce, startDeviceAuthorization, type DeviceAuthorization } from "./device.ts";
import { saveSession, type Session } from "./session.ts";

export async function login(providerId = "minimax"): Promise<Session> {
  const auth = await startDeviceAuthorization();
  const url = auth.verificationUriComplete ?? `${auth.verificationUri}?code=${auth.userCode}`;
  log.info("");
  log.info(`  client_id: ${CLIENT_ID}  audience: ${AUDIENCE}  scope: ${SCOPES.join(" ")}`);
  log.info(`  user code: ${auth.userCode}`);
  log.info(`  open in a browser: ${url}`);
  log.info(`  (waiting for approval, up to ${Math.round(auth.expiresInSec / 60)} min)`);
  log.info("");
  const session = await pollDeviceToken(auth);
  saveSession(session, providerId, { force: true });
  log.info(`  logged in: generation ${session.generation}, token good for ${Math.round(session.expiresAtMs / 1000 - Date.now() / 1000)}s`);
  log.info(`  saved to the database (${sessionId(providerId)})`);
  log.info("  later refreshes are automatic — nothing else to do.");
  authLog(
    dataDir(),
    `minimax/${providerId} login ok`,
    `generation ${session.generation}, access ${tokenFingerprint(session.accessToken)}, ` +
      `refresh ${tokenFingerprint(session.refreshToken)}, scope ${session.scopes.join(",") || "?"}, ` +
      `${Math.round(session.expiresAtMs / 1000 - Date.now() / 1000)}s left`,
  );
  return session;
}

/* ------------------------------------------------------------------ *
 * Login flow
 * ------------------------------------------------------------------ */

/**
 * MiniMax Code's login flow, registered for the `minimax` kind by the composition root.
 *
 * The waiting belongs to the framework: this only hands out a link and
 * answers one question at a time.
 */
export const minimaxLoginFlow: LoginFlow<Session> = {
  method: "device",
  label: "minimax",
  // 这两个数住在 endpoints.ts，而 endpoints.ts 反过来经 platform/providers 回到
  // 图上：谁先被求值谁就会读到对方还没初始化的常量（实测在这里炸过）。读到第一次
  // 用为止，值不变。
  get timeoutMs() {
    return DEVICE_POLL_TIMEOUT_MS;
  },
  get pollIntervalMs() {
    return DEVICE_POLL_INTERVAL_MS;
  },
  begin: async (_ctx: LoginContext): Promise<LoginTicket> => {
    const auth = await startDeviceAuthorization();
    return {
      method: "device",
      authorizationUrl: auth.verificationUriComplete ?? `${auth.verificationUri}?code=${auth.userCode}`,
      userCode: auth.userCode,
      expiresAtMs: Date.now() + auth.expiresInSec * 1000,
      message: "请在浏览器中打开上方链接并完成授权，之后此处会自动显示为已登录。",
      // The half-credential travels as it is: the row the panel stores keeps
      // the old shape, so a login that was still waiting survives a restart.
      state: { auth },
    };
  },
  poll: async (_ctx: LoginContext, ticket: LoginTicket): Promise<PollResult<Session>> => {
    const auth = ticket.state.auth as DeviceAuthorization;
    const r = await pollDeviceTokenOnce(auth);
    if (r.state === "approved") return { state: "approved", session: r.session };
    if (r.state === "denied") return { state: "failed", message: r.message };
    if (r.state === "expired") return { state: "expired", message: r.message };
    if (r.state === "slow_down") {
      // The upstream asks us to back off: wait five more seconds, the same
      // way the device flow handles slow_down.
      await new Promise((res) => setTimeout(res, 5000));
    }
    return { state: "pending" };
  },
  // The session is stored here: this is the one moment a login finishes, so
  // it may overwrite the older one.
  commit: (ctx: LoginContext, session: Session) => {
    saveSession(session, ctx.accountId, { force: true });
    return providerSecretId(ctx.accountId);
  },
};
