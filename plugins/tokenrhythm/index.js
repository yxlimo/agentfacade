// plugins/tokenrhythm/index.js — TokenRhythm 练手插件（JS 形态）。
//
// 数据面照 TS 现行平移（源：旧 TS 版/lib/tokenrhythm/，只读对照）：
//   config.ts        地址常量（API_BASE / INFER_BASE，env 可覆写 → 这里落默认值）
//   accounts.ts      凭据与会话的 store 键、登录链、会话有效性、写头
//   platform.ts      平台信封解析与失败分类（401/403/429/code!=0/缺 data）
//   wallet.ts        钱包与赠金批次的读取与字段映射
//   quota-plugin.ts  钱包视图、recoverAt、probe 的状态归约
//   upstream/status.ts 429 的 Retry-After 解析（头优先，正文兜底）
// IO 只经宿主原语：fetch（返回标准 Response）/ host.store / host.log / host.now / host.uuid。
// 本模块不碰 process/require 全局，不直接连库。
//
// 插件契约（方案 §3）：manifest + 钩子。开放平台四家无自有 kind（kind 缺省走
// openai），本插件只填 login/quota 数据面；kind 字段不导出（缺省即没有）。
//
// 形状裁决（与派单 exemplar 的差异，全部以 TS 为准，报告逐条列明）：
// - login 是 TS 的 password 账号密码登录链（accounts.ts 的 tokenRhythmLoginFlow），
//   不是 api_key。推理的 apiKey 由宿主开放平台面管理（写 key:provider:<id>:key），
//   与会话无关；本插件的 login 钩子只管会话（cookie+CSRF），commit 时落 store。
// - inferWith 是 "api_key"：推理走 openai kind 的 Bearer key（kinds/openai.ts、
//   compatible-platform.ts 工厂默认 inferWith:"api_key"）。本插件无自有 kind，
//   inferWith 声明的是「这家平台行用哪一份凭据推理」，与 login 的会话不是一回事。
// - QuotaProbe 状态集是 TS 的七态（ok/no_quota/blocked/unauthorized/
//   rate_limited/missing/unknown），不是四态。blocked 本插件从不产出（TS 也从不）。
// - 余额视图照 TS BalanceView：availableCny/currency/lots/nextExpiryAt/expiringCny。
//   任务描述里的 currency+amount+expiresAt 是 plan §5.1 后置的统一口径，TS 现行
//   没有，本步不提前收口（等阶段 2 额度面冻结再改）。

export const manifest = {
  id: "tokenrhythm",
  api: "^1",
  version: "1.1.0",
  // 开放平台无自有 kind（缺省走 openai）：不声明 platforms[]（宿主契约：
  // platforms 条目必带 kind，纯 quota 面插件不注册平台行）。inferWith 与
  // allowedHosts 由 quota 面承载；login 方法词由 loginFlow 导出自带。
  // §3 表：quota.probe 的声明面（id/baseUrls/label/fields）。
  quota: {
    // TS quota-plugin-id.ts：TOKENRHYTHM_WALLET_PLUGIN_ID。
    id: "tokenrhythm-wallet",
    // TS QuotaPlugin.baseUrls = [TOKENRHYTHM_INFER_BASE]（quota-plugin.ts）：
    // 认的是平台行推理地址，不是钱包接口地址。
    baseUrls: ["https://tokenrhythm.studio/v1"],
    label: "TokenRhythm 钱包",
    // TS fields = []：查额度用登录会话，不另填凭据段。
    fields: [],
    // 推理凭据：api_key（openai kind 工厂 inferWith，compatible-platform.ts）。
    inferWith: "api_key",
    // 钱包接口实际请求的域：API_BASE 的 origin（config.ts 默认值）。
    allowedHosts: ["tokenrhythm.studio"],
  },
  // 面板设置分段规则，原样平移（TS config-group.ts TOKENRHYTHM_CONFIG_GROUPS）。
  configGroups: [
    { prefix: "TOKENRHYTHM_", group: "tokenrhythm" },
    { prefix: "TOKEN_RHYTHM_", group: "tokenrhythm" },
    { key: "TOKENRHYTHM", group: "tokenrhythm" },
  ],
  configFields: [
    { key: "TOKENRHYTHM_API_BASE", label: "API 地址", type: "string" },
  ],
};

// ---------------------------------------------------------------------------
// 地址（TS config.ts；env 覆写形态在宿主侧，插件落默认值）
// ---------------------------------------------------------------------------

const API_BASE = "https://tokenrhythm.studio";
// 配置覆盖键（TS config.ts 同名环境变量）：默认值同上，调用时经 host.config.get 读取。
const API_BASE_KEY = "TOKENRHYTHM_API_BASE";
async function configBase(host, key, dflt) {
  let raw = null;
  try {
    raw = await host?.config?.get?.(key);
  } catch {
    raw = null;
  }
  const text = typeof raw === "string" ? raw.trim().replace(/\/+$/, "") : "";
  return text === "" ? dflt : text;
}
async function apiBaseOf(host) {
  return configBase(host, API_BASE_KEY, API_BASE);
}
const PERMANENT_AT = Date.parse("2099-12-31T00:00:00Z");

// TS accounts.ts / credential-ids.ts 的行键写法（providerSecretId）。
const credentialKey = (accountId) => `key:provider:${accountId}:account`;
const sessionKey = (accountId) => `session:provider:${accountId}`;

// ---------------------------------------------------------------------------
// 小工具（TS 原样平移）
// ---------------------------------------------------------------------------

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

const parseAt = (v) => {
  if (!v && v !== 0) return 0;
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? t : 0;
};

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// TS wallet.ts mask：账号只露尾巴两位数。

// TS accounts.ts cookieValue：取一个 Set-Cookie 里的值（到第一个 ";" 为止）。
function cookieValue(jar, name) {
  const hit = (jar ?? []).find((c) => String(c).startsWith(`${name}=`));
  if (!hit) return "";
  return String(hit).split(";")[0].split("=").slice(1).join("=");
}

// TS accounts.ts validSession：有 cookie、没过期、CSRF 里不带属性残留。
function validSession(host, raw) {
  if (!isPlainObject(raw) || !raw.cookie) return false;
  if (typeof raw.expiresAtMs === "number" && raw.expiresAtMs < host.now()) return false;
  if (typeof raw.csrf === "string" && raw.csrf.includes(";")) return false;
  return true;
}

// TS upstream/status.ts retryAfterMs：头优先（秒数或 HTTP 日期），正文兜底。
// 正文兜底的完整口径（分句边界、重试语义门、一分钟上限）与 TS 逐字一致。
const MAX_BODY_RETRY_MS = 60_000;
const BODY_RETRY_PATTERNS = [
  {
    source:
      "\\b(?:after|in|within|wait(?:ing)?(?:\\s+for)?|retry(?:\\s+again)?(?:\\s+(?:after|in))?|try\\s+again(?:\\s+in)?)\\s*(\\d+(?:\\.\\d+)?)\\s*(milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m)\\b",
    flags: "gi",
  },
  {
    source: "(\\d+(?:\\.\\d+)?)\\s*(秒钟|秒|分钟)(?:之后|以后|后)",
    flags: "g",
  },
];
const RETRY_SEMANTIC =
  /\b(?:retr(?:y|ies|ied|ying)|try\s+again|waits?|waiting|resets?|restored|restore)\b|重试|等待|恢复/i;
const CLAUSE_BREAKS = new Set([",", ";", ".", "!", "?", "，", "。", "；", "！", "？", "\r", "\n"]);

function clauseAround(text, index) {
  let start = 0;
  for (let i = index - 1; i >= 0; i--) {
    if (CLAUSE_BREAKS.has(text[i])) {
      start = i + 1;
      break;
    }
  }
  let end = text.length;
  for (let i = index; i < text.length; i++) {
    if (CLAUSE_BREAKS.has(text[i])) {
      end = i;
      break;
    }
  }
  return { start, end };
}

function hasRetrySemantic(text, start, end) {
  if (RETRY_SEMANTIC.test(text.slice(start, end))) return true;
  const clause = clauseAround(text, start);
  return RETRY_SEMANTIC.test(text.slice(clause.start, clause.end));
}

function unitToMs(value, unit) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  const u = String(unit).toLowerCase();
  if (u === "ms" || u === "millisecond" || u === "milliseconds") return Math.round(n);
  if (u === "s" || u === "sec" || u === "secs" || u === "second" || u === "seconds")
    return Math.round(n * 1000);
  if (u === "m" || u === "min" || u === "mins" || u === "minute" || u === "minutes")
    return Math.round(n * 60_000);
  if (u === "秒" || u === "秒钟") return Math.round(n * 1000);
  if (u === "分钟") return Math.round(n * 60_000);
  return null;
}

function retryAfterFromBody(body) {
  const text = String(body ?? "");
  if (!text) return null;
  for (const pattern of BODY_RETRY_PATTERNS) {
    const re = new RegExp(pattern.source, pattern.flags);
    for (;;) {
      const found = re.exec(text);
      if (found === null) break;
      if (found[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      const start = found.index;
      const end = start + found[0].length;
      if (!hasRetrySemantic(text, start, end)) continue;
      const ms = unitToMs(found[1], found[2]);
      if (ms === null) continue;
      if (ms > MAX_BODY_RETRY_MS) continue;
      return ms;
    }
  }
  return null;
}

// headers 可能是普通对象（小写键）或带 get() 的 Headers 形；两种都认。
function headerGet(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") {
    const v = headers.get(name);
    return v == null ? null : String(v);
  }
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  return key ? String(headers[key]) : null;
}

function retryAfterMs(host, headers, body) {
  const raw = headerGet(headers, "retry-after");
  if (raw) {
    const text = String(raw).trim();
    if (text) {
      const seconds = Number(text);
      if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000));
      const at = Date.parse(text);
      if (Number.isFinite(at)) return Math.max(0, at - host.now());
    }
  }
  return retryAfterFromBody(body);
}

// ---------------------------------------------------------------------------
// 平台信封（TS platform.ts platformApi 的平移；只经 fetch）
// ---------------------------------------------------------------------------

const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;

class SessionExpired extends Error {}
class RateLimited extends Error {
  constructor(message, retryAfterMsValue) {
    super(message);
    this.retryAfterMs = retryAfterMsValue;
  }
}
class PlatformFailure extends Error {}

// TS platform.ts requestUrl：没给 base 或给的就是默认那台，路径接在配置地址后；
// 给了别的地址（平台行指到别处），按 URL 解析，以它的 origin 为根。
function requestUrl(apiBase, base, path) {
  const other = String(base ?? "").trim();
  if (!other || other === apiBase || other === API_BASE) return `${apiBase}${path}`;
  return new URL(path, other).toString();
}


// 读路径：GET，带 cookie。写路径本插件不用（probe 只读）。
// 成功返回信封的 data；失败按 TS 的分类抛错，由上层归状态。
async function platformGet(host, path, session) {
  const apiBase = await apiBaseOf(host);
  const url = requestUrl(apiBase, undefined, path);
  let r;
  try {
    r = await fetch(url, {
      method: "GET",
      headers: { Cookie: session.cookie, Accept: "application/json" },
    });
  } catch (e) {
    throw e;
  }
  const text = await r.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  const status = Number(r.status ?? 0);
  if (status === 401) {
    await forgetSession(host, session.accountId);
    throw new SessionExpired("登录已过期");
  }
  if (status === 403) {
    // 读路径 403 = 会话没了（TS platform.ts：!write 分支清会话抛 unauthorized）。
    if (body?.code === "CSRF_INVALID") {
      throw new PlatformFailure("安全校验失败：会话的 CSRF 令牌不对，重新登录再试");
    }
    await forgetSession(host, session.accountId);
    throw new SessionExpired("登录已过期");
  }
  if (status === 429) {
    throw new RateLimited(
      `接口被限流了（HTTP 429）：${body?.message ?? text.slice(0, 200)}`,
      retryAfterMs(host, r.headers, text),
    );
  }
  if (status < 200 || status >= 300) {
    throw new PlatformFailure(`接口失败（HTTP ${status}）：${body?.message ?? text.slice(0, 200)}`);
  }
  if (body && typeof body.code !== "undefined" && body.code !== 0) {
    throw new PlatformFailure(`接口返回 code=${body.code}：${body.message ?? ""}`);
  }
  if (!body || typeof body.data === "undefined") {
    throw new PlatformFailure("接口响应结构异常，缺少 data 字段");
  }
  return body.data;
}

// ---------------------------------------------------------------------------
// 会话（TS accounts.ts：load/save/forget/sessionFor/login）
// ---------------------------------------------------------------------------

// The wrapper chooses the namespace by key shape: session and
// provider-key ids are credentials and belong in host.store.secrets
// (kind session/key/account), other state stays in account
function secretKindOf(key) {
  if (typeof key !== "string") return "";
  if (key.startsWith("session:provider:")) return "session";
  if (key.startsWith("key:provider:")) return key.endsWith(":key") ? "key" : "account";
  return "";
}

async function storeGet(host, key) {
  const kind = secretKindOf(key);
  const v = kind ? await host.store.secrets.get(key) : await host.store.account.get(key);
  if (v == null) return null;
  if (typeof v === "string") {
    try {
      return JSON.parse(v);
    } catch {
      return null;
    }
  }
  return v;
}

async function storeSet(host, key, value) {
  const kind = secretKindOf(key);
  if (kind) await host.store.secrets.set(key, value, kind);
  else await host.store.account.set(key, value);
}

async function loadSession(host, accountId) {
  const raw = await storeGet(host, sessionKey(accountId));
  if (raw && typeof raw.cookie === "string") {
    const session = { ...raw, accountId };
    return validSession(host, session) ? session : null;
  }
  return null;
}

async function saveSession(host, session) {
  await storeSet(host, sessionKey(session.accountId), session);
}

async function forgetSession(host, accountId) {
  try {
    await host.store.secrets.delete(sessionKey(accountId));
  } catch {
    /* nothing to clean up */
  }
}

function normalizeCredential(raw) {
  return {
    account: String(raw?.account ?? ""),
    password: String(raw?.password ?? ""),
    apiKey: raw?.apiKey ? String(raw.apiKey) : null,
  };
}

async function credentialOf(host, accountId) {
  const stored = await storeGet(host, credentialKey(accountId));
  return stored ? normalizeCredential(stored) : null;
}

// 没给的字段保持原样（TS saveTokenRhythmCredential）。
async function saveCredential(host, accountId, patch) {
  const stored = await storeGet(host, credentialKey(accountId));
  const next = {
    account: patch.account ?? String(stored?.account ?? ""),
    password: patch.password ?? String(stored?.password ?? ""),
    apiKey: patch.apiKey === undefined ? (stored?.apiKey ?? null) : patch.apiKey,
  };
  await storeSet(host, credentialKey(accountId), next);
  return next;
}

// TS accounts.ts requestLogin：POST /api/auth/login，cookie 在 Set-Cookie 里，
// 正文给的是这个账号是谁。Set-Cookie 在标准 Response.headers 里
// （getSetCookie() 多值优先，单值头兜底）。
async function requestLogin(host, accountId, account, password) {
  const apiBase = await apiBaseOf(host);
  const r = await fetch(`${apiBase}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ account, password }),
  });
  const text = await r.text();
  const status = Number(r.status ?? 0);
  if (status < 200 || status >= 300) {
    throw new PlatformFailure(`登录失败（HTTP ${status}）：${text.slice(0, 200)}`);
  }
  let jar = [];
  if (typeof r.headers?.getSetCookie === "function") {
    try {
      jar = r.headers.getSetCookie().map((c) => String(c));
    } catch {
      jar = [];
    }
  }
  if (!jar.length) {
    const single = headerGet(r.headers, "set-cookie");
    if (single) jar = [single];
  }
  const cookie = jar.map((c) => String(c).split(";")[0]).join("; ");
  if (!cookie.includes("tr_session=")) {
    throw new PlatformFailure("登录没有拿到会话 cookie");
  }
  let body = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = {};
  }
  const now = host.now();
  return {
    accountId,
    cookie,
    csrf: cookieValue(jar, "tr_csrf"),
    userId: String(body?.data?.user?.id ?? ""),
    name: String(body?.data?.user?.name ?? ""),
    obtainedAtMs: now,
    expiresAtMs: now + SESSION_TTL_MS,
  };
}

// 用存着的账号密码登录并落库（TS accounts.login）。没配凭据是配置缺失，
// 抛普通 Error，由 probe 的外层按 missing 之外的未知处理——但 probe 入口
// 已先判 missing（见下），这里抛错只会走 unknown 分支。保持 TS 抛错语义。
async function login(host, accountId) {
  const credential = await credentialOf(host, accountId);
  if (!credential?.account || !credential.password) {
    throw new Error(`账号 ${accountId} 没有配置登录账号`);
  }
  const session = await requestLogin(host, accountId, credential.account, credential.password);
  await saveSession(host, session);
  return session;
}

async function sessionFor(host, accountId) {
  const stored = await loadSession(host, accountId);
  if (stored) return stored;
  return login(host, accountId);
}

// ---------------------------------------------------------------------------
// 钱包（TS wallet.ts wallet()/credits() 的平移）
// ---------------------------------------------------------------------------

async function readWallet(host, session) {
  const data = await platformGet(host, "/api/wallet/summary", session);
  return {
    currency: String(data?.currency ?? "CNY"),
    availableCny: num(data?.availableBalanceCny),
    giftAvailableCny: num(data?.giftAvailableCny),
    rechargeCny: num(data?.rechargeBalanceCny),
    giftTotalCny: num(data?.giftTotalCny),
    giftStatus: String(data?.giftStatus ?? ""),
    asOf: data?.asOf ?? null,
  };
}

async function readCredits(host, session) {
  const data = await platformGet(
    host,
    "/api/wallet/expiring-credits?page=1&pageSize=50&includeInactive=true&includePermanent=true",
    session,
  );
  const list = (Array.isArray(data?.list) ? data.list : []).map((row) => ({
    id: String(row?.id ?? ""),
    source: String(row?.source ?? ""),
    sourceLabel: String(row?.sourceLabel ?? ""),
    remainingCny: num(row?.remainingCny),
    expiresAt: row?.expiresAt ?? null,
    status: String(row?.status ?? ""),
  }));
  return {
    summary: {
      expiringCny: num(data?.summary?.expiringBalanceCny),
      nextExpiryAt: data?.summary?.nextExpiryAt ?? null,
    },
    list,
  };
}

// 一次读钱包连带读赠金清单；任一失败整次失败（TS accountStatuses 的 try 块
// 里 wallet 与 credits 顺序await，第一个抛错就不再往下）。
async function readAccountWallet(host, accountId) {
  const stored = await credentialOf(host, accountId);
  const saved = await loadSession(host, accountId);
  if (!saved && !(stored?.account && stored?.password)) {
    // 没填账号密码也没有可用的登录会话：不是平台拒了，是用户还没填 → missing。
    // 通过 Cookie 登录（importToken）时只有 session 行，没有账号密码，照样能查钱包。
    return { accountId, wallet: null, credits: null, error: "这个账号还没有账号密码", errorKind: "missing", errorRetryAfterMs: null };
  }
  try {
    const session = await sessionFor(host, accountId);
    const wallet = await readWallet(host, session);
    const credits = await readCredits(host, session);
    return { accountId, wallet, credits, error: null, errorKind: null, errorRetryAfterMs: null };
  } catch (e) {
    if (e instanceof SessionExpired) {
      return { accountId, wallet: null, credits: null, error: e.message, errorKind: "unauthorized", errorRetryAfterMs: null };
    }
    if (e instanceof RateLimited) {
      return { accountId, wallet: null, credits: null, error: e.message, errorKind: "rate_limited", errorRetryAfterMs: e.retryAfterMs ?? null };
    }
    if (e instanceof PlatformFailure) {
      return { accountId, wallet: null, credits: null, error: e.message, errorKind: "unknown", errorRetryAfterMs: null };
    }
    // 网络/超时等宿主 fetch 抛错：TS 里是普通 Error，被 wallet.ts 记成
    // errorKind="unknown"（非 TokenRhythmError 时）。这里同样归 unknown，但
    // message 要带上抛错名（TS quota-plugin describeThrow 的口径在 probe 外层）。
    const message = e instanceof Error ? e.message : String(e);
    return { accountId, wallet: null, credits: null, error: message, errorKind: "unknown", errorRetryAfterMs: null };
  }
}

// ---------------------------------------------------------------------------
// 视图与 recoverAt（TS quota-plugin.ts tokenRhythmWalletViews / tokenRhythmRecoverAt）
// ---------------------------------------------------------------------------

function walletViews(upstreamId, accountId, status) {
  const wallet = status.wallet;
  if (!wallet) return [];
  const lots = (status.credits?.list ?? []).map((lot) => ({
    id: lot.id,
    sourceLabel: lot.sourceLabel || lot.source,
    remaining: Number(lot.remainingCny ?? 0),
    expiresAt: parseAt(lot.expiresAt),
    status: lot.status || "",
  }));
  const nextExpiryAt = parseAt(status.credits?.summary?.nextExpiryAt);
  const expiring = lots
    .filter((lot) => lot.expiresAt > 0 && lot.expiresAt < PERMANENT_AT)
    .reduce((sum, lot) => sum + lot.remaining, 0);
  return [
    {
      upstreamId,
      accountId,
      balance: {
        available: Number(wallet.availableCny ?? 0),
        total: Number(wallet.availableCny ?? 0),
        used: 0,
        unit: wallet.currency || "CNY",
        lots,
        nextExpiryAt: Number.isFinite(nextExpiryAt) ? nextExpiryAt : 0,
        expiring,
        note: "TokenRhythm 钱包余额",
      },
    },
  ];
}

function recoverAt(host, status) {
  if (!status?.wallet) return null;
  const now = host.now();
  const lots = status.credits?.list ?? [];
  const live = lots.filter((lot) => Number(lot.remainingCny ?? 0) > 0);
  const candidates = (live.length ? live : lots)
    .map((lot) => parseAt(lot.expiresAt))
    .filter((at) => at > now);
  if (candidates.length) return Math.min(...candidates);
  const next = parseAt(status.credits?.summary?.nextExpiryAt);
  return next > now ? next : null;
}

// TS quota-plugin.ts describeThrow：一句人类能读的「抛了什么」。
function describeThrow(error) {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError")
      return `等平台超时（${error.message}）`;
    if (error.name === "TypeError") return `连不上平台（${error.message}）`;
    return `${error.name}：${error.message}`;
  }
  return String(error);
}

// TS quota-state.ts quotaProbe：造一次探测结果的唯一入口。
function makeProbe(state, message, extra = {}) {
  return {
    state,
    views: extra.views ?? [],
    recoverAt: extra.recoverAt ?? null,
    message,
  };
}

// TS quota-plugin.ts stateOfFailure：没读到钱包时翻成哪一种状态。
function stateOfFailure(host, status) {
  const message = status.error ?? "平台没有返回结果";
  switch (status.errorKind) {
    case "missing":
      return makeProbe("missing", "账号上没有账号密码，无法查询钱包");
    case "unauthorized":
      return makeProbe("unauthorized", message);
    case "rate_limited":
      return makeProbe("rate_limited", message, {
        recoverAt: status.errorRetryAfterMs == null ? null : host.now() + status.errorRetryAfterMs,
      });
    default:
      return makeProbe("unknown", `未能查询钱包：${message}`);
  }
}

// ---------------------------------------------------------------------------
// 钩子面
// ---------------------------------------------------------------------------

// host 在模块求值期不存在（§3：钩子经宿主分发时注入）。这里用一个模块级
// 绑定：宿主在分发前调 __bindHost(host)（或 register 时传入）。桩与真宿主
// 都走这一个口；未绑定的调用直接归 unknown 并记日志，不 reject。
let boundHost = null;

export function __bindHost(host) {
  boundHost = host;
}

function currentHost() {
  if (boundHost) return boundHost;
  // 宿主侧 __bindHost 绑定面本单未补（与四家回退全局 host 的现状对齐；日后新增插件同样回退全局 host）。
  const g = globalThis.host;
  return g && typeof g === "object" ? g : null;
}

// TS QuotaPlugin.probe(account: ProviderRow)：入参至少要 { id }。任务契约写
// { accountId, apiKeyRef? }——apiKeyRef 本插件不读（钱包只认会话，TS fields=[]），
// 两种入参都收：优先 accountId，其次 id。upstreamId 优先入参带的 platform，
// 没有就用账号 id 占位（宿主分发时应给平台行；quotaViewsOf 在 TS 侧会按当前
// 账号行重写 upstreamId/accountId，快照里这一份怎么写不影响面板分组）。
export async function quotaProbe(accountRef) {
  const host = currentHost();
  const accountId = String(accountRef?.accountId ?? accountRef?.id ?? "");
  const upstreamId = String(accountRef?.platform ?? accountRef?.upstreamId ?? accountId);
  if (!host) {
    return makeProbe("unknown", "宿主未绑定 host，无法查询钱包");
  }
  let status;
  try {
    status = await readAccountWallet(host, accountId);
  } catch (e) {
    // 不许 reject：翻不动的都归 unknown（TS quota-plugin-registry.ts QuotaPlugin.probe 注释）。
    const message = `查询钱包时抛出异常：${describeThrow(e)}`;
    try {
      host.log?.warn?.(`[tokenrhythm] quotaProbe ${accountId}: ${message}`);
    } catch {}
    return makeProbe("unknown", message);
  }
  if (!status.wallet) return stateOfFailure(host, status);
  const available = Number(status.wallet.availableCny ?? 0);
  const currency = status.wallet.currency || "CNY";
  if (available <= 0) {
    return makeProbe("no_quota", `钱包已见底：剩余 ${available} ${currency}`, {
      recoverAt: recoverAt(host, status),
    });
  }
  return makeProbe("ok", `钱包剩余 ${available} ${currency}`, {
    views: walletViews(upstreamId, accountId, status),
  });
}

// login 钩子（TS accounts.ts tokenRhythmLoginFlow）：面板账号密码登录链。
// begin 给一张只在面板里成立的 ticket；submit 用面板给的账号密码换会话
// （不写会话，commit 才写——TS login-flow.ts 的纪律）；commit 落 store 并
// 返回凭据行 id（TS commit 返回 providerSecretId(ctx.accountId)）。
//
// 宿主注入面：本钩子按 §3 的 login(flow, cb) 形状设计，但 TS 的 LoginFlow
// 是 {begin, submit, commit} 三步对象——积分面不同。下一次宿主定稿时二选一
// 对齐；本步照 TS 三步平移，保证行为等价，形状差异记报告。
// 手动粘贴浏览器 Cookie 登录：tokenrhythm 的会话音量就在 Cookie 里
// （tr_session + tr_csrf），不需要再走账号密码去换一遍。
function importCookieSession(host, token, accountId) {
  const raw = String(token ?? "").trim().replace(/^cookie\s*:\s*/i, "");
  if (!raw) throw new PlatformFailure("缺少 Cookie。");
  const pairs = raw
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.includes("="));
  const cookie = pairs.join("; ");
  if (!pairs.some((p) => p.startsWith("tr_session=") && p.length > "tr_session=".length)) {
    throw new PlatformFailure("Cookie 里没有 tr_session，无法作为 TokenRhythm 会话。");
  }
  const csrfPair = pairs.find((p) => p.startsWith("tr_csrf="));
  const now = host.now();
  return {
    accountId,
    cookie,
    csrf: csrfPair ? csrfPair.slice("tr_csrf=".length) : "",
    userId: "",
    name: "",
    obtainedAtMs: now,
    expiresAtMs: now + SESSION_TTL_MS,
  };
}

export const loginFlow = {
  method: "password",
  label: "账号密码",
  async begin(host, _ctx) {
    const nowHost = typeof host?.now === "function" ? host : currentHost();
    return {
      method: "password",
      authorizationUrl: "",
      userCode: "",
      expiresAtMs: (nowHost?.now?.() ?? Date.now()) + 5 * 60_000,
      message: "在面板中填写账号与密码，然后点击「登录」。",
      state: {},
    };
  },
  async submit(host, ctx, input) {
    const accountId = String(ctx?.accountId ?? boundHostAccount(ctx) ?? "");
    const remember = input?.extra?.remember !== "false";
    const account = input?.username ?? "";
    const password = input?.password ?? "";
    const session = await requestLogin(host ?? currentHost(), accountId, account, password);
    const stored = await credentialOf(host ?? currentHost(), accountId);
    await saveCredential(host ?? currentHost(), accountId, {
      account,
      password: remember ? password : stored?.password ?? "",
      apiKey: stored?.apiKey ?? null,
    });
    return session;
  },
  async importToken(host, ctx, token) {
    const h = host ?? currentHost();
    const accountId = String(ctx?.accountId ?? boundHostAccount(ctx) ?? "");
    const session = importCookieSession(h, token, accountId);
    await saveSession(h, session);
    return {
      ok: true,
      message: "Cookie 已导入。",
      credentialId: sessionKey(accountId),
      accountId,
    };
  },
  async commit(host, ctx, session) {
    await saveSession(host ?? currentHost(), session);
    return sessionKey(ctx.accountId);
  },
};

function boundHostAccount(ctx) {
  return ctx?.accountId ?? null;
}

// §3 表的 credential.test/refresh 面：本插件在 TS 侧没有独立的 credential
// 钩子（会话状态由 wallet.ts tokenRhythmStatus 给、健康由 quota 面给），
// 不导出——缺省即没有。
