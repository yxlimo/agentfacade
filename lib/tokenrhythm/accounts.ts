// lib/tokenrhythm/accounts.ts — the TokenRhythm account: one row, one wallet.
//
// TokenRhythm is a relay station: one account, one wallet, one inference key.
// The wallet is only readable with the session cookie, and the session comes
// from a login with the account and password — the proxy does that itself and
// keeps the cookie on this machine, so the browser and CookieCloud are not in
// the way.
//
// Every account is a row of the provider table (lib/platform/providers.ts), the same as
// on every other platform: the platform says how to talk to it, a row is one
// login. There is no "tenant number" any more — that was the shape before the
// account model, when one platform row had to carry several logins.
//
// An account row owns two secrets:
//
//   key:provider:<account>:account      { account, password, apiKey }
//   session:provider:<account>          the wallet cookie
//
// The account and the password are for the wallet; the key is for the
// inference. They are different things on the platform: the key cannot read
// the wallet, and the session cannot call the models.
//
// The old shape is gone: the tenants used to live on the platform row, numbered
// in their ids (`key:provider:tokenrhythm:tenant-2`, `account:tokenrhythm:2`).
// Those records were moved onto account rows once and the old copy is not read
// any more — reading it back would hand a brand new account the identity of an
// old tenant, and the account ids say nothing about tenancy any more.

import { writeSession } from "../account/session.ts";
import { dataDir as sharedDataDir } from "../core/paths.ts";
import { deleteSecret, getSecret, setSecret } from "../store/index.ts";
import { providerSecretId } from "../platform/providers.ts";
import { registerLoginFlow, type LoginContext, type LoginTicket, type SubmitInput } from "../account/login-flow.ts";
// 存下来的那份会话的形状是旧版本留下的：读之前先收窄。
import { jsonObjectOf } from "../dialect/json-value.ts";
// 地址住在 lib/tokenrhythm/config.ts（叶子模块）：这一层与 kinds 那一层互相
// 引着，地址放在外面，两边读的是同一份常量。
import { TOKENRHYTHM_API_BASE } from "./config.ts";

/** One account: what logs in, and the key the inference uses. */
export interface TokenRhythmCredential {
  account: string;
  password: string;
  /** The key the inference uses, when it is configured. */
  apiKey: string | null;
}

/** Where the credentials of an account live. */
export function tokenRhythmCredentialSecretId(accountId: string): string {
  return providerSecretId(accountId, "account");
}

/**
 * 账号行的凭据。
 *
 * 只读新位置（`key:provider:<id>:account`）。旧库里的凭据按租户号存着，早已
 * 归位到账号行上；再读旧位置会让**新建**的账号继承一个旧租户的身份 ——
 * 不是新建，那是接管。
 */
export function tokenRhythmCredentialOf(accountId: string): TokenRhythmCredential | null {
  const id = tokenRhythmCredentialSecretId(accountId);
  const stored = getSecret<Partial<TokenRhythmCredential>>(id);
  return stored ? normalize(stored) : null;
}

/** 存一个账号的凭据。没给的字段保持原样。 */
export function saveTokenRhythmCredential(
  accountId: string,
  patch: Partial<TokenRhythmCredential>,
): TokenRhythmCredential {
  const id = tokenRhythmCredentialSecretId(accountId);
  const stored = getSecret<Partial<TokenRhythmCredential>>(id);
  const next: TokenRhythmCredential = {
    account: patch.account ?? String(stored?.account ?? ""),
    password: patch.password ?? String(stored?.password ?? ""),
    apiKey: patch.apiKey === undefined ? (stored?.apiKey ?? null) : patch.apiKey,
  };
  setSecret(id, "account", next);
  return next;
}

function normalize(raw: Partial<TokenRhythmCredential>): TokenRhythmCredential {
  return {
    account: String(raw.account ?? ""),
    password: String(raw.password ?? ""),
    apiKey: raw.apiKey ? String(raw.apiKey) : null,
  };
}

/* ------------------------------------------------------------------ *
 * The session
 * ------------------------------------------------------------------ */

export interface TokenRhythmSession {
  /** The account row this session belongs to. */
  accountId: string;
  /** The cookies the session needs. */
  cookie: string;
  /** The CSRF token, for the writes that need it. */
  csrf: string;
  userId: string;
  name: string;
  obtainedAtMs: number;
  /** The cookie lives for thirty days. */
  expiresAtMs: number;
}

export function dataDir(): string {
  return sharedDataDir();
}

/** Where the session of an account lives. */
export function sessionId(accountId: string): string {
  return providerSecretId(accountId);
}

/** Is this session one the platform would still accept? */
function validSession(raw: unknown): boolean {
  const record = jsonObjectOf(raw);
  if (!record?.cookie) return false;
  const expiresAtMs = record.expiresAtMs;
  // The cookie lives for thirty days; an expired one is no session.
  if (typeof expiresAtMs === "number" && expiresAtMs < Date.now()) return false;
  // A session written before the CSRF value was read properly carries the
  // cookie's attributes with it ("…; Max-Age"). The platform would refuse
  // every write with it, so such a session is no session either.
  const csrf = record.csrf;
  if (typeof csrf === "string" && csrf.includes(";")) return false;
  return true;
}

/**
 * 一个账号的会话。
 *
 * 旧库里会话是一张表（一个 provider 一行，按租户号分格），现在一个账号一行。
 * 读到表就整张搬一遍 —— 只搬当前这一格的话，别的租户那一格会被这次的写入盖
 * 掉，它们就得重新登录。
 */
/**
 * 这一份会话现在在哪。
 *
 * 只有一处：账号行自己的那一格。旧位置的记录不再读，也不再搬——搬过一次的
 * 账号会在下次启动时带着别人的身份回来。
 */
export function loadSession(accountId: string): TokenRhythmSession | null {
  const id = sessionId(accountId);
  const raw = getSecret<Partial<TokenRhythmSession>>(id);
  if (raw && typeof raw.cookie === "string") {
    const session = { ...(raw as TokenRhythmSession), accountId };
    return validSession(session) ? session : null;
  }
  return null;
}

/** Atomic write, 0600 — this file is a credential. */
export function saveSession(
  session: TokenRhythmSession,
  options: { force?: boolean } = {},
): void {
  writeSession(sessionId(session.accountId), session, options);
}

/** Forget the session of an account: the next call logs in again. */
export function forgetSession(accountId: string): void {
  if (getSecret(sessionId(accountId))) deleteSecret(sessionId(accountId));
}

/**
 * 注销：把这个账号的凭据全删掉。
 *
 * 只删它自己那一份（`key:provider:<id>:account` 与 `session:provider:<id>`）：
 * 删账号要留下的只有请求日志与聚合统计，所以这里删完就没痕迹了。
 */
export function forgetTokenRhythmCredential(accountId: string): number {
  const ids = [tokenRhythmCredentialSecretId(accountId), sessionId(accountId)];
  let removed = 0;
  for (const id of ids) {
    if (!getSecret(id)) continue;
    deleteSecret(id);
    removed++;
  }
  return removed;
}

export class TokenRhythmError extends Error {
  status: number;
  /**
   * 这次是哪种拒法。
   *
   * 平台的回答里没有这个分别，但调用方要分：会话没了要重新登录，限流等一会儿
   * 就好，其余是「问不到」。把三种混成同一句话，额度就只能一律当「不知道」。
   */
  kind: TokenRhythmErrorKind;
  /** 平台说多久之后再来（毫秒）；没说就是 null。 */
  retryAfterMs: number | null;

  constructor(message: string, status = 502, kind: TokenRhythmErrorKind = "unknown") {
    super(message);
    this.status = status;
    this.kind = kind;
    this.retryAfterMs = null;
  }
}

/** 平台拒绝的三种情形。 */
export type TokenRhythmErrorKind = "unauthorized" | "rate_limited" | "unknown";

/**
 * 登录回答的样子。
 *
 * {code, data:{user:{id,name}}}：会话在 cookie 里，正文里给的是这个账号是谁。
 */
interface LoginAnswer {
  data?: { user?: { id?: string | number; name?: string } };
}

/**
 * 用一组账号密码登录，把会话拿回来（不存）。
 *
 * 存着的凭据走 login()，面板上临时输的走 loginWithCredentials()。
 */
async function requestLogin(
  accountId: string,
  account: string,
  password: string,
): Promise<TokenRhythmSession> {
  const r = await fetch(`${TOKENRHYTHM_API_BASE}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ account, password }),
  });
  const text = await r.text();
  if (!r.ok) {
    throw new TokenRhythmError(`登录失败（HTTP ${r.status}）：${text.slice(0, 200)}`, 502);
  }
  const jar = r.headers.getSetCookie?.() ?? [];
  const cookie = jar.map((c) => c.split(";")[0]).join("; ");
  if (!cookie.includes("tr_session=")) {
    throw new TokenRhythmError("登录没有拿到会话 cookie", 502);
  }
  let body: LoginAnswer = {};
  try {
    body = JSON.parse(text);
  } catch {
    /* the cookies are what matter */
  }
  return {
    accountId,
    cookie,
    // The cookie's value ends at the first ";" — the rest of the Set-Cookie
    // line is attributes ("Max-Age=…"), and splitting on "=" alone would keep
    // them in the value.
    csrf: cookieValue(jar, "tr_csrf"),
    userId: String(body?.data?.user?.id ?? ""),
    name: String(body?.data?.user?.name ?? ""),
    obtainedAtMs: Date.now(),
    expiresAtMs: Date.now() + 30 * 24 * 3600 * 1000,
  };
}

/** Log in with the stored account and password, and keep the session. */
export async function login(accountId: string): Promise<TokenRhythmSession> {
  const credential = tokenRhythmCredentialOf(accountId);
  if (!credential?.account || !credential.password) {
    throw new TokenRhythmError(`账号 ${accountId} 没有配置登录账号`, 500);
  }
  const session = await loginWithCredentials(accountId, credential.account, credential.password);
  // 会话在这里落库：自动登录这条路不走登录链（没有 commit 那一步）。
  saveSession(session, { force: true });
  return session;
}

/**
 * 用面板给的账号密码登录，换一份会话并记住账号。
 *
 * 不写会话：写会话是登录链的 commit 那一件事（见 lib/account/login-flow.ts）。
 *
 * 「记住密码」：记住了就把密码也存进 secrets（新部署没有 .env 也能自动登录），
 * 没记住就只记账号 —— 密码不进数据库。
 */
export async function loginWithCredentials(
  accountId: string,
  account: string,
  password: string,
  remember = true,
): Promise<TokenRhythmSession> {
  const session = await requestLogin(accountId, account, password);
  const stored = tokenRhythmCredentialOf(accountId);
  saveTokenRhythmCredential(accountId, {
    account,
    password: remember ? password : stored?.password ?? "",
    apiKey: stored?.apiKey ?? null,
  });
  return session;
}

/** The value of one cookie in a Set-Cookie list. */
export function cookieValue(jar: string[], name: string): string {
  const hit = jar.find((c) => c.startsWith(`${name}=`));
  if (!hit) return "";
  return hit.split(";")[0].split("=").slice(1).join("=");
}

/**
 * The headers a write request needs.
 *
 * The platform checks three things on a POST: the session cookie, a CSRF
 * token sent twice — once as the `tr_csrf` cookie, once as the
 * `X-CSRF-Token` header — and the browser's fetch metadata. The last one
 * is why a plain `fetch` from a script is refused: the header says the
 * request came from the page itself, and a cross-site page cannot fake it.
 * The browser sets `Sec-Fetch-Site`; a script has to say it itself.
 */
export function writeHeaders(session: TokenRhythmSession): Record<string, string> {
  return {
    Accept: "application/json",
    "content-type": "application/json",
    Cookie: session.cookie,
    "X-CSRF-Token": session.csrf,
    "Sec-Fetch-Site": "same-origin",
    Origin: TOKENRHYTHM_API_BASE,
  };
}

/** The session for an account: the stored one, or a fresh login. */
export async function sessionFor(accountId: string): Promise<TokenRhythmSession> {
  const stored = loadSession(accountId);
  if (stored) return stored;
  return login(accountId);
}

/* ------------------------------------------------------------------ *
 * 登录链
 * ------------------------------------------------------------------ */

/**
 * TokenRhythm 的登录链（登记给 lib/account/login-flow.ts）。
 *
 * 面板上就是账号密码：没有链接，没有轮询，一次提交就完事。会话在 commit 那
 * 一步落库 —— 那是唯一写它的地方。
 */
registerLoginFlow<TokenRhythmSession>("tokenrhythm", {
  method: "password",
  label: "账号密码",
  begin: async (_ctx: LoginContext): Promise<LoginTicket> => ({
    method: "password",
    authorizationUrl: "",
    userCode: "",
    expiresAtMs: Date.now() + 5 * 60_000,
    message: "在面板中填写账号与密码，然后点击「登录」。",
    state: {},
  }),
  submit: async (ctx: LoginContext, input: SubmitInput): Promise<TokenRhythmSession> => {
    // 「记住密码」是面板上的那个勾：没勾就只记账号，密码不进数据库。
    const remember = input.extra?.remember !== "false";
    return loginWithCredentials(
      ctx.accountId,
      input.username ?? "",
      input.password ?? "",
      remember,
    );
  },
  // 会话在这里落库：面板那条路只写这一次。
  //
  // 推理用的 key 是另一回事：cookie 只读得到钱包，key 才是推理用的。key 由
  // 用户在面板上填（开放平台的推理 key 走 writeOpenPlatformKey，存到
  // key:provider:<账号>:key），网关不替人建一把 —— 平台只把完整值给一次，
  // 用户看不到也换不掉。
  commit: async (ctx: LoginContext, session: TokenRhythmSession): Promise<string> => {
    saveSession(session, { force: true });
    return providerSecretId(ctx.accountId);
  },
});
