import { log } from "../../core/log.ts";
import { AuthError } from "../../core/auth-error.ts";
import { authLog } from "../../account/auth-log.ts";
import { tokenFingerprint } from "../../account/token-fingerprint.ts";
import { providerSecretId } from "../../platform/providers.ts";
import { beginLoginFlow, driveLogin, type LoginContext, type LoginFlow } from "../../account/login-flow.ts";
import { dataDir, jwtExp, jwtUid, normalizeEpoch, regionOf, saveSession, sessionId, type WorkBuddySession } from "./session.ts";
import { authHeaders, requestJson } from "./http.ts";
import { AUTH_STATE_PATH, AUTH_TOKEN_PATH, ENDPOINTS, LOGIN_ACCOUNT_PATH } from "./endpoints.ts";
import { AUTH_PLATFORM, LOGIN_PENDING, LOGIN_TIMEOUT_MS, POLL_INTERVAL_MS } from "./shared.ts";

/**
 * Run the browser login: ask for a state, print the URL, and poll until the
 * user has approved.
 */
/** 登录的第一步的结果：给用户一个链接。 */
export interface WorkBuddyLoginStart {
  /** 服务端这边的 state。半凭据，不进日志。 */
  state: string;
  /** 用户要点的那个地址。 */
  authUrl: string;
  /** 过期时刻。 */
  expiresAtMs: number;
}

/**
 * 登录的第一步：建一个 state，给用户一个链接。
 *
 * 浏览器只管登录，state 在服务端 —— 批准之后服务端拿它换 token。
 */
export async function startLogin(providerId = "workbuddy-cn"): Promise<WorkBuddyLoginStart> {
  const region = regionOf(providerId);
  const base = ENDPOINTS[region];
  const start = await requestJson(`${base.base}${AUTH_STATE_PATH}?platform=${AUTH_PLATFORM}`, {
    method: "POST",
    headers: authHeaders(),
    body: "{}",
  });
  const state = start.body?.data?.state;
  const authUrl = start.body?.data?.authUrl;
  if (start.status !== 200 || !state || !authUrl) {
    throw new AuthError(
      `login start failed (HTTP ${start.status})`,
      `WorkBuddy 没有返回登录链接：${JSON.stringify(start.body).slice(0, 200)}`,
      502,
    );
  }
  return {
    state: String(state),
    authUrl: String(authUrl),
    expiresAtMs: Date.now() + LOGIN_TIMEOUT_MS,
  };
}

/**
 * 登录的第二步：轮询 state，等用户在浏览器里批准。
 *
 * 拿到的是一份会话（没有存库 —— 存不存由调用的人决定）。
 */
export async function pollLogin(
  providerId = "workbuddy-cn",
  state: string,
  deadlineMs?: number,
): Promise<WorkBuddySession> {
  const region = regionOf(providerId);
  const base = ENDPOINTS[region];
  const deadline = deadlineMs ?? Date.now() + LOGIN_TIMEOUT_MS;
  let token = "";
  let refreshToken = "";
  let domain = base.base.replace(/^https?:\/\//, "");
  let expiresAt = 0;

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    const poll = await requestJson(`${base.base}${AUTH_TOKEN_PATH}?state=${encodeURIComponent(state)}`, {
      method: "GET",
      headers: authHeaders(),
    });
    const code = poll.body?.code;
    if (code === LOGIN_PENDING) continue;
    if (code !== 0) {
      throw new AuthError(
        `login failed (code ${code})`,
        `WorkBuddy 拒绝了登录：${poll.body?.msg ?? ""}`,
        502,
      );
    }
    const data = poll.body?.data ?? {};
    if (!data.accessToken) continue;
    token = String(data.accessToken);
    refreshToken = String(data.refreshToken ?? "");
    expiresAt = normalizeEpoch(data.expiresAt);
    if (data.domain) domain = String(data.domain);
    break;
  }
  if (!token) {
    throw new AuthError("login timed out", "登录窗口已过期，请重启服务后重试。", 504);
  }

  const uid = jwtUid(token);
  let nickname = "";
  try {
    const profile = await requestJson(
      `${base.base}${LOGIN_ACCOUNT_PATH}?state=${encodeURIComponent(state)}`,
      { method: "GET", headers: { ...authHeaders(), Authorization: `Bearer ${token}` } },
    );
    nickname = String(profile.body?.data?.nickname ?? "");
  } catch {
    /* the profile is a nicety, not a requirement */
  }

  const now = Date.now();
  return {
    accessToken: token,
    refreshToken,
    uid,
    nickname: nickname || uid.slice(0, 8),
    domain,
    region,
    generation: 1,
    expiresAtMs: expiresAt || jwtExp(token) || now + 3600 * 1000,
    refreshExpiresAtMs: now + 30 * 24 * 3600 * 1000,
    loginAtMs: now,
    refreshedAtMs: now,
  };
}

/**
 * 登录链落在哪个账号上。
 *
 * 面板与命令行都从账号行的 id 出发：凭据就是落在那一行上的。
 */
function loginContext(providerId: string): LoginContext {
  return {
    accountId: providerId,
    platform: "workbuddy",
    region: regionOf(providerId),
  };
}

/**
 * WorkBuddy 的登录链：建 state → 用户在浏览器里批准 → 轮询拿会话 → 落库。
 *
 * `pollLogin` 自己就在里头等到批准或者窗口过期，所以这一条只问一轮：返回
 * 的是终态，抛出来的错（被拒、超时）也原样往上走。
 */
export const workbuddyLoginFlow: LoginFlow<WorkBuddySession> = {
  method: "browser",
  label: "workbuddy",
  pollIntervalMs: POLL_INTERVAL_MS,
  timeoutMs: LOGIN_TIMEOUT_MS,
  begin: async (ctx) => {
    const start = await startLogin(ctx.accountId);
    return {
      method: "browser",
      authorizationUrl: start.authUrl,
      userCode: "",
      expiresAtMs: start.expiresAtMs,
      message: "请在浏览器中打开上方链接并完成登录，之后此处会自动显示为已登录。",
      state: { state: start.state },
    };
  },
  poll: async (ctx, ticket) => {
    const session = await pollLogin(ctx.accountId, String(ticket.state.state ?? ""), ticket.expiresAtMs);
    return { state: "approved", session };
  },
  commit: (ctx, session) => {
    saveSession(session, ctx.accountId, { force: true });
    return providerSecretId(ctx.accountId);
  },
};

/**
 * 登录：建 state → 用户在浏览器里登录 → 轮询 → 存会话。
 *
 * 面板上要用的是上面那两半（startLogin / pollLogin），这里是一体的。
 * 走的都是上面登记的这条链接，与面板同一条。
 */
export async function login(providerId = "workbuddy-cn"): Promise<WorkBuddySession> {
  const region = regionOf(providerId);
  const ctx = loginContext(providerId);
  const ticket = await beginLoginFlow("workbuddy", ctx);

  log.info("");
  log.info(`  region: ${region}  base: ${ENDPOINTS[region].base}`);
  log.info(`  open in a browser: ${ticket.authorizationUrl}`);
  log.info(`  (waiting for approval, up to ${Math.round(LOGIN_TIMEOUT_MS / 60000)} min)`);
  log.info("");

  const { session } = await driveLogin<WorkBuddySession>("workbuddy", ctx, ticket, ticket.expiresAtMs);
  log.info(
    `  logged in: ${session.nickname}, token good for ${Math.round(session.expiresAtMs / 1000 - Date.now() / 1000)}s`,
  );
  log.info(`  saved to the database (${sessionId(providerId)})`);
  authLog(
    dataDir(),
    `workbuddy ${region} login ok`,
    `generation ${session.generation}, access ${tokenFingerprint(session.accessToken)}, ` +
      `refresh ${tokenFingerprint(session.refreshToken)}, ` +
      `${Math.round(session.expiresAtMs / 1000 - Date.now() / 1000)}s left`,
  );
  log.info("  later refreshes are automatic — nothing else to do.");
  return session;
}
