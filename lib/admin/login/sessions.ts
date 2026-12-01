import { log } from "../../core/log.ts";
import crypto from "node:crypto";
import { deleteCached, listCached, peekCached, setCached, withLock } from "../../store/index.ts";
import { AuthError, authLog } from "../../account/credential.ts";
import { dataDir } from "../../core/paths.ts";
// Side-effect import: this module registers minimax's login flow
import "../../minimax/oauth.ts";
import type { DeviceAuthorization as MinimaxDeviceAuthorization } from "../../minimax/oauth.ts";
// Side-effect import: this module registers qoder's login flow
import "../../qoder/auth.ts";
import type { DeviceAuthorization as QoderDeviceAuthorization } from "../../qoder/auth.ts";
import { accountsOfPlatform, provider, type ProviderRow } from "../../platform/providers.ts";
// Side-effect import: this module registers zcode's login flow
import "../../zcode/auth.ts";
import type { ZcodeLogin } from "../../zcode/auth.ts";
import { beginLoginFlow, driveLogin, type LoginContext, type LoginMethod, type LoginTicket } from "../../account/login-flow.ts";
import { regionOf as workBuddyRegionOf } from "../../workbuddy/auth.ts";
// Side-effect import: this module registers tokenrhythm's login flow
import "../../tokenrhythm/accounts.ts";
// Side-effect import: this module registers sensenova's login flow
import "../../sensenova/auth.ts";

// Side-effect import: this module registers intern-ai's login flow
import "../../intern-ai/login-flow.ts";

/** 一次登录的状态。 */
export type LoginStatus = "pending" | "approved" | "failed" | "expired" | "cancelled";

/** 一次登录会话，存进 cache 表的那一行。 */
export interface StoredLogin {
  loginId: string;
  upstreamId: string;
  accountId: string;
  status: LoginStatus;
  method: LoginMethod;
  /** 用户要点的那个地址。 */
  authorizationUrl: string;
  /** 设备流的大字码。 */
  userCode: string;
  /** 过期时刻。Unix 毫秒。 */
  expiresAt: number;
  /** 给人看的一句话。 */
  message: string;
  /** 账号密码型上游的账号名。 */
  username: string;
  /** 轮询用的材料。半凭据，不进日志。 */
  poll: Record<string, unknown> | null;
  /** 登录成功后落库的凭据 id。 */
  credentialId: string;
}

/** cache 表里这一行的键。 */
function cacheKey(loginId: string): string {
  return `login:${loginId}`;
}

/** 读一次登录会话。 */
function loadLogin(loginId: string): StoredLogin | null {
  if (!loginId) return null;
  const row = peekCached<StoredLogin>(cacheKey(loginId));
  return row?.data ?? null;
}

/** 写一次登录会话。 */
function saveLogin(session: StoredLogin): void {
  setCached(cacheKey(session.loginId), session);
}

/** 改一次登录会话的几个字段。 */
export function updateLogin(loginId: string, patch: Partial<StoredLogin>): StoredLogin | null {
  const current = loadLogin(loginId);
  if (!current) return null;
  const next = { ...current, ...patch };
  saveLogin(next);
  return next;
}

/** 一个多久以前的登录会话可以扔了。 */
const SESSION_TTL_MS = 24 * 3600 * 1000;

/** 把过期与已结束的会话清掉。cache 表没有别的清理逻辑。 */
function cleanupLogins(): void {
  const now = Date.now();
  for (const row of listCached("login:")) {
    if (now - row.at > SESSION_TTL_MS) deleteCached(row.id);
  }
}

/** 错误怎么变成面板上的话。 */
export function errorText(e: unknown): string {
  const err = e as { hint?: string; message?: string };
  const hint = err?.hint ?? "";
  const code = err?.message ?? "";
  if (hint && code && !hint.includes(code)) return `${hint}（${code}）`;
  return hint || code || "登录未成功。";
}

/* ------------------------------------------------------------------ *
 * 开始
 * ------------------------------------------------------------------ */

/** 一个上游的「开始」结果。 */
interface Started {
  method: LoginMethod;
  authorizationUrl: string;
  userCode: string;
  expiresAt: number;
  message: string;
  poll: Record<string, unknown> | null;
}

/** MiniMax：设备流，有大字码。
 *
 * 登录链本身登记在 lib/minimax/oauth.ts 的 registerLoginFlow 里，这里只要把
 * 账号行的 id 交给它。 */
async function startMinimax(accountId: string): Promise<Started> {
  const ctx: LoginContext = {
    accountId,
    platform: "minimax",
    region: "",
  };
  const ticket = await beginLoginFlow("minimax", ctx);
  // SAFETY: the ticket comes from the minimax flow's begin, which puts the
  // DeviceAuthorization it fetched under state.auth
  const auth = ticket.state.auth as unknown as Record<string, unknown>;
  return {
    method: ticket.method,
    authorizationUrl: ticket.authorizationUrl,
    userCode: ticket.userCode,
    expiresAt: ticket.expiresAtMs,
    message: ticket.message,
    // 半凭据照旧摊进这一层再存：形状没变，重启前还在等的登录照旧能接上。
    poll: { kind: "minimax", auth },
  };
}

/** Qoder：设备流，但没有大字码（挑战是本地算的）。
 *
 * 登录链本身登记在 lib/qoder/auth.ts 的 registerLoginFlow 里，这里只要把
 * 账号行的 id 交给它。 */
async function startQoder(accountId: string): Promise<Started> {
  const ctx: LoginContext = {
    accountId,
    platform: "qoder",
    region: "",
  };
  const ticket = await beginLoginFlow("qoder", ctx);
  // SAFETY: the ticket comes from the qoder flow's begin, which puts the
  // DeviceAuthorization it built under state.auth
  const auth = ticket.state.auth as unknown as Record<string, unknown>;
  return {
    method: ticket.method,
    authorizationUrl: ticket.authorizationUrl,
    userCode: ticket.userCode,
    expiresAt: ticket.expiresAtMs,
    message: ticket.message,
    // 半凭据照旧摊进这一层再存：形状没变，重启前还在等的登录照旧能接上。
    poll: { kind: "qoder", auth },
  };
}

/** ZCode：浏览器 OAuth，CLI 那一套（init 拿链接，poll 拿 JWT）。
 *
 * 登录链本身登记在 lib/zcode/auth.ts 的 registerLoginFlow 里，这里只要把
 * 账号行的 id 交给它。 */
async function startZcode(accountId: string, platform = "zcode"): Promise<Started> {
  const ctx: LoginContext = {
    accountId,
    platform,
    region: "",
  };
  const ticket = await beginLoginFlow("zcode", ctx);
  // SAFETY: rows with poll.kind === "zcode" are written by startZcode alone
  // and its login field is the ZcodeLogin that init returned
  const login = ticket.state.login as unknown as Record<string, unknown>;
  return {
    method: ticket.method,
    authorizationUrl: ticket.authorizationUrl,
    userCode: ticket.userCode,
    expiresAt: ticket.expiresAtMs,
    message: ticket.message,
    // 半凭据照旧摊进这一层再存：形状没变，重启前还在等的登录照旧能接上。
    poll: { kind: "zcode", login },
  };
}

/** WorkBuddy：浏览器流，state 在服务端。
 *
 * 登录链本身登记在 lib/workbuddy/auth.ts 的 registerLoginFlow 里，这里只要把
 * 账号行的 id 交给它。 */
async function startWorkBuddy(accountId: string): Promise<Started> {
  const ctx: LoginContext = {
    accountId,
    platform: "workbuddy",
    region: workBuddyRegionOf(accountId),
  };
  const ticket = await beginLoginFlow("workbuddy", ctx);
  return {
    method: ticket.method,
    authorizationUrl: ticket.authorizationUrl,
    userCode: ticket.userCode,
    expiresAt: ticket.expiresAtMs,
    message: ticket.message,
    // 半凭据照旧摊进这一层再存：形状没变，重启前还在等的登录照旧能接上。
    poll: { kind: "workbuddy", ...ticket.state },
  };
}

/**
 * 在某个账号上开始一次登录。
 *
 * account_id 是 provider 表那一行的 id（账号）。不给就用这个平台下的第一个
 * 账号 —— 面板在平台那一行上点「登录」时不一定带着账号。
 *
 * 同一个账号的「开始」用锁串行化：两次同时开始会各自在上游那里建一份状态，
 * 互相踩。
 */
export async function beginLogin(upstreamId: string, accountId = ""): Promise<StoredLogin> {
  cleanupLogins();
  const id = crypto.randomUUID();
  const row = accountFor(upstreamId, accountId);
  if (!row) {
    throw new AuthError(
      "no account",
      accountId
        ? `没有这个账号：${accountId}。`
        : `这个平台还没有账号，请先在面板上新增一个。`,
      400,
    );
  }
  const started = await withLock(`login:${row.id}`, async () => {
    // The provider says which kind it is; the kind says how to log in.
    switch (row.kind) {
      case "minimax":
        return startMinimax(row.id);
      case "qoder":
        return startQoder(row.id);
      case "zcode":
        return startZcode(row.id, row.platform);
      case "workbuddy":
        return startWorkBuddy(row.id);
      default:
        // 两种方言（用户自己加的开放平台）没有登录这一说：它用推理 Key。
        // 说清楚怎么办，而不是只说「不行」—— 按钮的名字照面板上实际的写
        // （一格时写「API Key」，几段凭据时写「凭据」）。
        throw new AuthError(
          "no login",
          `这个上游没有登录方式：${upstreamId}。这类平台用推理 Key，` +
            `点账号那一行的「API Key」（有额度凭据时是「凭据」）把它填进去。`,
          400,
        );
    }
  });
  const session: StoredLogin = {
    loginId: id,
    // 平台是那条路径与那一组目录；账号才是这份登录落在哪一行。
    upstreamId: row.platform,
    accountId: row.id,
    status: "pending",
    method: started.method,
    authorizationUrl: started.authorizationUrl,
    userCode: started.userCode,
    expiresAt: started.expiresAt,
    message: started.message,
    username: "",
    poll: started.poll,
    credentialId: "",
  };
  saveLogin(session);
  // 轮询在后台跑：面板关掉也不影响。
  if (started.poll) void pollLoop(session);
  return session;
}

/* ------------------------------------------------------------------ *
 * 轮询
 * ------------------------------------------------------------------ */

/**
 * 后台轮询。
 *
 * 轮询到结果就更新那一行：成功了是 approved，失败是 failed（带中文的话）。
 * 用户中途取消的，就不写凭据了。
 */
async function pollLoop(session: StoredLogin): Promise<void> {
  try {
    const credentialId = await runPoll(session);
    const current = loadLogin(session.loginId);
    if (!current || current.status === "cancelled") return;
    updateLogin(session.loginId, {
      status: "approved",
      message: "登录完成。",
      credentialId,
    });
    // 登录的结果要留痕：容器重建就没有日志了，凭据自己的日志里也只有
    // 「刷新成功」，看不出当初是怎么登上去的。
    authLog(dataDir(), `${session.accountId} 登录成功`, credentialId);
    log.info(`[LOGIN] ${session.accountId} 登录成功`);
  } catch (e) {
    const current = loadLogin(session.loginId);
    if (!current || current.status === "cancelled") return;
    updateLogin(session.loginId, { status: "failed", message: errorText(e) });
    authLog(dataDir(), `${session.accountId} 登录失败`, errorText(e));
    log.warn(`[LOGIN] ${session.accountId} 登录失败：${errorText(e)}`);
  }
}

/** 跑上游自己的轮询，成功后把凭据存起来，返回凭据的 id。 */
async function runPoll(session: StoredLogin): Promise<string> {
  const poll = session.poll ?? {};
  const providerId = session.accountId;
  switch (poll.kind) {
    case "minimax": {
      // SAFETY: rows with poll.kind === "minimax" are written by startMinimax
      // alone and its auth field is the DeviceAuthorization that begin fetched
      const auth = poll.auth as unknown as MinimaxDeviceAuthorization;
      const ctx: LoginContext = {
        accountId: providerId,
        platform: session.upstreamId,
        region: "",
      };
      const ticket: LoginTicket = {
        method: "device",
        authorizationUrl: session.authorizationUrl,
        userCode: session.userCode,
        expiresAtMs: session.expiresAt,
        message: session.message,
        state: { auth },
      };
      const { credentialId } = await driveLogin("minimax", ctx, ticket, session.expiresAt);
      return credentialId;
    }
    case "qoder": {
      // SAFETY: rows with poll.kind === "qoder" are written by startQoder alone
      // and its auth field is the DeviceAuthorization that begin built
      const auth = poll.auth as unknown as QoderDeviceAuthorization;
      const ctx: LoginContext = {
        accountId: providerId,
        platform: session.upstreamId,
        region: "",
      };
      const ticket: LoginTicket = {
        method: "device",
        authorizationUrl: session.authorizationUrl,
        userCode: session.userCode,
        expiresAtMs: session.expiresAt,
        message: session.message,
        state: { auth },
      };
      const { credentialId } = await driveLogin("qoder", ctx, ticket, session.expiresAt);
      return credentialId;
    }
    case "workbuddy": {
      const state = String(poll.state ?? "");
      const ctx: LoginContext = {
        accountId: providerId,
        platform: session.upstreamId,
        region: workBuddyRegionOf(providerId),
      };
      const ticket: LoginTicket = {
        method: "browser",
        authorizationUrl: session.authorizationUrl,
        userCode: session.userCode,
        expiresAtMs: session.expiresAt,
        message: session.message,
        state: { state },
      };
      const { credentialId } = await driveLogin("workbuddy", ctx, ticket, session.expiresAt);
      return credentialId;
    }
    case "zcode": {
      // SAFETY: rows with poll.kind === "zcode" are written by startZcode alone
      // and its login field is the ZcodeLogin that init returned
      const login = poll.login as unknown as ZcodeLogin;
      const ctx: LoginContext = {
        accountId: providerId,
        platform: session.upstreamId,
        region: "",
      };
      const ticket: LoginTicket = {
        method: "browser",
        authorizationUrl: session.authorizationUrl,
        userCode: session.userCode,
        expiresAtMs: session.expiresAt,
        message: session.message,
        state: { login },
      };
      const { credentialId } = await driveLogin("zcode", ctx, ticket, session.expiresAt);
      return credentialId;
    }
    default:
      throw new AuthError("unknown poll", "该登录会话没有可轮询的内容。", 400);
  }
}

/**
 * 这个账号名下的登录记录，按时间排。
 *
 * 登录会话都在 cache 表里，多进程共享：面板那个进程读到的和网关这个进程写下
 * 的是同一批行。
 */
export function loginsOf(accountId: string): StoredLogin[] {
  const sessions: StoredLogin[] = [];
  for (const row of listCached("login:")) {
    const session = peekCached<StoredLogin>(row.id)?.data;
    if (!session || session.accountId !== accountId) continue;
    sessions.push(session);
  }
  return sessions;
}

/**
 * 一次登录到哪一步了。
 *
 * 还是 pending、但已经过了过期时间，就是过期了。
 */
export function getLoginStatus(loginId: string): StoredLogin | null {
  const current = loadLogin(loginId);
  if (!current) return null;
  if (current.status === "pending" && current.expiresAt > 0 && Date.now() > current.expiresAt) {
    return updateLogin(loginId, { status: "expired", message: "登录窗口已过期，请重新发起登录。" });
  }
  return current;
}

/** 用户不等了。 */
export function cancelLogin(loginId: string): { ok: boolean; message: string } {
  const current = loadLogin(loginId);
  if (!current) return { ok: false, message: `没有这次登录：${loginId}` };
  if (current.status !== "pending") {
    return { ok: false, message: `这次登录已结束（${current.status}）。` };
  }
  updateLogin(loginId, { status: "cancelled", message: "登录已取消。" });
  return { ok: true, message: "登录已取消。" };
}

/**
 * 删账号时把这个账号的登录会话全部清掉，包括还在轮询的那几条。
 *
 * 账号 id 会被复用：留一条 pending 会话，下一个顶着这个 id 的账号就会显示
 * 「正在登录」，明明没人在登。先把会话标记取消（在途的轮询看到不是 pending
 * 就不会写回凭据），再删掉缓存行 —— 顺序反过来，轮询回调可能又把会话写回来。
 * 账已经不在了，这些会话没有任何人还需要它。
 */
export function forgetLogins(accountId: string): number {
  const sessions = loginsOf(accountId);
  for (const session of sessions) {
    // 先停：把在途轮询的会话合上，回调醒来就不会再写凭据。
    if (session.status === "pending") cancelLogin(session.loginId);
    // 再删行：一条不留，id 会被下一个账号复用。
    deleteCached(cacheKey(session.loginId));
  }
  return sessions.length;
}

/**
 * 面板给的 upstream + account 落到哪一行。
 *
 * 账号是数据（一行一份登录），平台是模板：给了账号 id 就用它，没给就用这个平台
 * 下的第一个账号。两者都没有就是 null，调用方要说「先在面板上新增一个」。
 */
export function accountFor(upstreamId: string, accountId: string): ProviderRow | null {
  const wanted = String(accountId ?? "").trim();
  if (wanted) return provider(wanted);
  const platform = String(upstreamId ?? "").trim();
  if (!platform) return null;
  return accountsOfPlatform(platform)[0] ?? null;
}
