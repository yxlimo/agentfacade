// plugins/sensenova/index.js — SenseNova 额度插件（JS 形态）。
//
// 数据面照 TS 现行平移（源：旧 TS 版/lib/sensenova/，只读对照）：
//   config.ts        地址常量（推理 / 平台 / IAM）与默认值
//   quota-plugin.ts  积分池视图、recoverAt、probe 的状态归约
//   quota.ts         pool-usage 的解析（池、窗口、活动积分）
//   platform.ts      控制台信封与失败分类、401 清会话、429 Retry-After
//   auth/*           会话键、错误分类、四步 OAuth2 登录链、PKCE、refresh
// IO 只经宿主原语：fetch（返回标准 Response）/ host.store / host.log / host.now / host.uuid。
// 本模块不碰 process/require 全局，不直接连库。
//
// 插件契约（方案 §3）：manifest + 钩子。开放平台无自有 kind（缺省走
// openai），本插件只填 login/quota 数据面；kind 字段不导出（缺省即没有）。
//
// 形状裁决（全部以 TS 为准）：
// - login 是 TS 的 password 账号密码链（auth/flow.ts senseNovaLoginFlow.method）。
//   推理的 apiKey 由宿主开放平台面管理（key:provider:<id>:key），与会话无关；
//   本插件的 login 只管会话（OAuth2 token + cookie），commit 时落 store。
// - inferWith 是 "api_key"：推理走 openai kind 的 Bearer key（kinds 工厂默认）。
// - QuotaProbe 状态集是 TS 的七态（ok/no_quota/blocked/unauthorized/
//   rate_limited/missing/unknown）。本插件从不产出 blocked（TS 也从不）。
// - 视图照 TS SenseNova：credits 格（活动积分 total=0/used=0/remaining/lots/note）
//   + tokenPlan 格（周期积分两窗口）。不产出 balance 格。
// - probe 只认已存会话：没会话直接 missing，不自动登录（TS quota-plugin.ts:122-123）。
//   会话过期靠 loginFlow 重登；refreshSession 只在 loginFlow 链路内可用（见下）。

export const manifest = {
  id: "sensenova",
  api: "^1",
  version: "1.1.0",
  // 开放平台无自有 kind（缺省走 openai）：不声明 platforms[]（宿主契约：
  // platforms 条目必带 kind，纯 quota 面插件不注册平台行）。inferWith 与
  // allowedHosts 由 quota 面承载；login 方法词由 loginFlow 导出自带。
  // §3 表：quota.probe 的声明面（id/baseUrls/label/fields）。
  quota: {
    // TS quota-plugin-id.ts SENSE_NOVA_POOLS_PLUGIN_ID。
    id: "sensenova-pools",
    // TS QuotaPlugin.baseUrls（quota-plugin.ts:118）：认的是平台行推理地址。
    baseUrls: ["https://token.sensenova.cn/v1"],
    label: "SenseNova 资源池",
    // TS fields = []：查额度用登录会话，不另填凭据段（quota-plugin.ts:119）。
    fields: [],
    // 推理凭据：api_key（openai kind 工厂 inferWith）。
    inferWith: "api_key",
    // 实际请求的域：推理 token.sensenova.cn + 控制台 platform.sensenova.cn
    // + 身份服务 iam.sensecoreapi.cn（TS config.ts 三地址）。
    allowedHosts: ["token.sensenova.cn", "platform.sensenova.cn", "iam.sensecoreapi.cn"],
  },
  // 面板设置分段规则，原样平移（TS config-group.ts SENSENOVA_CONFIG_GROUPS）。
  configGroups: [{ prefix: "SENSENOVA_", group: "sensenova" }],
  configFields: [
    { key: "SENSENOVA_PLATFORM_BASE", label: "控制台地址", type: "string" },
    { key: "SENSENOVA_IAM_BASE", label: "IAM 地址", type: "string" },
  ],
};

// ---------------------------------------------------------------------------
// 地址（TS config.ts；env 覆写形态在宿主侧，插件落默认值）
// ---------------------------------------------------------------------------

const PLATFORM_BASE = "https://platform.sensenova.cn";
const IAM_BASE = "https://iam.sensecoreapi.cn";
// 配置覆盖键（TS config.ts 同名环境变量）：默认值同上，调用时经 host.config.get 读取。
const PLATFORM_BASE_KEY = "SENSENOVA_PLATFORM_BASE";
const IAM_BASE_KEY = "SENSENOVA_IAM_BASE";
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
async function platformBaseOf(host) {
  return configBase(host, PLATFORM_BASE_KEY, PLATFORM_BASE);
}
async function iamBaseOf(host) {
  return configBase(host, IAM_BASE_KEY, IAM_BASE);
}
const CLIENT_ID = "nova";

// TS credential-ids.ts providerSecretId(providerId, suffix) 的写法。
const credentialKey = (accountId) => `key:provider:${accountId}:account`;
const sessionKey = (accountId) => `session:provider:${accountId}`;

// ---------------------------------------------------------------------------
// 小工具（TS 原样平移）
// ---------------------------------------------------------------------------

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// TS auth/session.ts jsonObjectOf 收窄的等价物：非对象读成 null。
const jsonObjectOf = (v) => (isPlainObject(v) ? v : null);

// TS auth/http.ts cookieHeader：把 Set-Cookie 列表变成一个 Cookie 头。
function cookieHeader(setCookies) {
  const out = [];
  for (const line of setCookies ?? []) {
    const pair = String(line).split(";")[0] ?? "";
    if (!pair.includes("=")) continue;
    out.push(pair);
  }
  return out.join("; ");
}

// TS auth/http.ts cookieValue：从 Set-Cookie 列表里取出一个 cookie 的值。
function cookieValue(setCookies, name) {
  for (const line of setCookies ?? []) {
    const pair = String(line).split(";")[0] ?? "";
    if (!pair.startsWith(`${name}=`)) continue;
    return pair.slice(name.length + 1);
  }
  return "";
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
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

// Set-Cookie 多值头：宿主回传形照 tokenrhythm 已定形（数组 ["set-cookie"] 优先）。
function setCookiesOf(r) {
  if (Array.isArray(r?.headers?.["set-cookie"])) return r.headers["set-cookie"].map(String);
  if (Array.isArray(r?.setCookie)) return r.setCookie.map(String);
  if (typeof r?.headers?.getSetCookie === "function") {
    try {
      const v = r.headers.getSetCookie();
      if (Array.isArray(v)) return v.map(String);
    } catch {
      /* 落到单值头 */
    }
  }
  const single = headerGet(r?.headers, "set-cookie");
  return single ? [single] : [];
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

// TS auth/http.ts CookieJar：按域名分开的 cookie 罐子（JS 里用普通对象实现）。
function newCookieJar() {
  return new Map();
}

function jarRemember(jar, r, url) {
  const host = hostOf(url);
  if (!jar.has(host)) jar.set(host, new Map());
  const sub = jar.get(host);
  for (const line of setCookiesOf(r)) {
    const pair = String(line).split(";")[0] ?? "";
    const index = pair.indexOf("=");
    if (index <= 0) continue;
    sub.set(pair.slice(0, index), pair.slice(index + 1));
  }
}

function jarForUrl(jar, url) {
  const sub = jar.get(hostOf(url));
  if (!sub?.size) return "";
  return cookieHeader([...sub.entries()].map(([k, v]) => `${k}=${v}`));
}

function jarAll(jar) {
  const out = [];
  for (const sub of jar.values()) {
    for (const [k, v] of sub.entries()) out.push(`${k}=${v}`);
  }
  return cookieHeader(out);
}

// ---------------------------------------------------------------------------
// 错误分类（TS auth/errors.ts classify / SenseNovaError 的平移）
// ---------------------------------------------------------------------------

class SenseNovaError extends Error {
  constructor(kind, message, status = 502) {
    super(message);
    this.name = "SenseNovaError";
    this.kind = kind;
    this.status = status;
    this.retryAfterMs = null;
  }
}

function classify(status, body, what) {
  const record = jsonObjectOf(body);
  const details = record?.details;
  const items = Array.isArray(details) ? details : [];
  const reason = String(jsonObjectOf(items.find((d) => Boolean(jsonObjectOf(d)?.reason)))?.reason ?? "");
  const localized = String(jsonObjectOf(items.find((d) => Boolean(jsonObjectOf(d)?.message)))?.message ?? "");
  const message = String(record?.message ?? record?.error_description ?? record?.error ?? localized ?? "").slice(0, 200);
  const tail = reason ? `（${reason}）` : message ? `：${message}` : "";
  if (status === 401) {
    return new SenseNovaError("auth", `${what}：会话已过期或没带对（HTTP 401）${tail}`, 503);
  }
  if (status === 403) {
    return new SenseNovaError("forbidden", `${what}：没有权限（HTTP 403）${tail}`);
  }
  if (status === 429) {
    return new SenseNovaError("rate", `${what}：被限流了（HTTP 429），稍后再试`);
  }
  if (status === 400 || status === 422) {
    return new SenseNovaError("request", `${what}：请求被拒（HTTP ${status}）${tail}`);
  }
  if (status === 404) {
    return new SenseNovaError("request", `${what}：接口不存在（HTTP 404）`);
  }
  return new SenseNovaError("upstream", `${what}：上游返回 HTTP ${status}${tail}`);
}

function describeThrow(error) {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError")
      return `等控制台超时（${error.message}）`;
    if (error.name === "TypeError") return `连不上控制台（${error.message}）`;
    return `${error.name}：${error.message}`;
  }
  return String(error);
}

// ---------------------------------------------------------------------------
// store 原语（TS getSecret/setSecret readSession 的平移）
// ---------------------------------------------------------------------------

// The wrapper chooses the namespace by key shape: session and
// provider-key ids are credentials and belong in host.store.secrets
// (kind session/key/account), salt and other state stays in account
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

// TS auth/session.ts loadSession：有 accessToken 与 refreshToken 才算数。
async function loadSession(host, accountId) {
  const raw = await storeGet(host, sessionKey(accountId));
  const record = jsonObjectOf(raw);
  if (!record?.accessToken || !record?.refreshToken) return null;
  return { ...record, accountId };
}

async function saveSession(host, session) {
  await storeSet(host, sessionKey(session.accountId), {
    cookie: session.cookie,
    accessToken: session.accessToken,
    refreshToken: session.refreshToken,
    expiresAtMs: session.expiresAtMs,
    obtainedAtMs: session.obtainedAtMs,
    username: session.username,
  });
}

async function clearSession(host, accountId) {
  try {
    await host.store.secrets.delete(sessionKey(accountId));
  } catch {
    /* 没什么可清的了 */
  }
}

// TS auth/session.ts StoredAccount {user,password,apiKey}。
async function storedAccount(host, accountId) {
  const raw = await storeGet(host, credentialKey(accountId));
  return jsonObjectOf(raw);
}

function normalizeCredential(raw) {
  return {
    user: String(raw?.user ?? ""),
    password: String(raw?.password ?? ""),
    apiKey: raw?.apiKey ? String(raw.apiKey) : null,
  };
}

// ---------------------------------------------------------------------------
// 控制台信封（TS platform.ts requestJson / consoleApi 的平移；只经 fetch）
// ---------------------------------------------------------------------------

function parseJsonBody(text) {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return { message: text.slice(0, 200) };
  }
}

function pathnameOf(url) {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

// TS platform.ts consoleUrl：没给 base 或给的就是默认那台，路径接在配置地址后
// （带 /lite 前缀）；给了别的地址按 URL 解析，以它的 origin 为根。
function consoleUrl(platformBase, base, path) {
  const other = String(base ?? "").trim();
  if (!other || other === platformBase) return `${platformBase}/lite${path}`;
  return new URL(`/lite${path}`, other).toString();
}

async function requestJson(host, url, session, init = {}) {
  const method = init.method ?? "GET";
  const headers = {
    Accept: "application/json",
    Authorization: `Bearer ${session.accessToken}`,
    ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
  };
  const r = await fetch(url, {
    method,
    headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const text = await r.text();
  const body = parseJsonBody(text);
  const status = Number(r.status ?? 0);
  if (status < 200 || status >= 300) {
    // 会话没了就把会话清掉：留着它，下一次还是会拿它去撞同一堵墙。
    if (status === 401) await clearSession(host, session.accountId);
    const error = classify(status, body, `控制台接口 ${pathnameOf(url)} 失败`);
    // 429 会带 Retry-After（有时只写在正文里）：只在这一处补上。
    error.retryAfterMs = retryAfterMs(host, r.headers, text);
    throw error;
  }
  // 有些接口用 code 表示业务错误。成功的结果里没有这个字段。
  const code = body?.code;
  if (typeof code === "number" && code !== 0) {
    throw new SenseNovaError(
      "request",
      `控制台接口 ${pathnameOf(url)} 返回 code=${code}：${String(body?.message ?? "")}`,
    );
  }
  return body;
}

async function consoleApi(host, path, session, init = {}) {
  const platformBase = await platformBaseOf(host);
  return requestJson(host, consoleUrl(platformBase, init.base, path), session, init);
}

// ---------------------------------------------------------------------------
// 积分池（TS quota.ts parse* / poolUsage 的平移）
// ---------------------------------------------------------------------------

function classifyPoolType(poolType) {
  if (poolType === "dedicated") return "dedicated";
  if (poolType === "default") return "general";
  return "other";
}

function parseWindow(raw) {
  const record = jsonObjectOf(raw);
  return {
    limit: num(record?.limit),
    used: num(record?.used),
    remaining: num(record?.remaining),
    resetAt: num(record?.reset_at),
  };
}

function parsePool(raw) {
  const record = jsonObjectOf(raw);
  const poolType = String(record?.pool_type ?? "");
  const modelIds = record?.model_ids;
  return {
    id: String(record?.id ?? ""),
    name: String(record?.name ?? ""),
    kind: classifyPoolType(poolType),
    poolType,
    modelIds: Array.isArray(modelIds) ? modelIds.map(String) : [],
    window5h: parseWindow(record?.window_5h),
    window7d: parseWindow(record?.window_7d),
    grantBalance: num(record?.grant_balance),
    nearestGrantExpiry: num(record?.nearest_grant_expiry),
    nearestGrantExpiringBalance: num(record?.nearest_grant_expiring_balance),
  };
}

function parsePoolUsage(body) {
  const record = jsonObjectOf(body);
  const plan = jsonObjectOf(record?.plan);
  const pools = record?.pools;
  return {
    plan: {
      id: String(plan?.id ?? ""),
      name: String(plan?.name ?? ""),
      type: String(plan?.type ?? ""),
    },
    pools: Array.isArray(pools) ? pools.map(parsePool) : [],
  };
}

function rollingRemaining(pool) {
  return Math.min(pool.window5h.remaining, pool.window7d.remaining);
}

function totalRemaining(pool) {
  return rollingRemaining(pool) + pool.grantBalance;
}

// TS quota.ts poolUsage：endpointBase 是控制台那一台的根。
async function poolUsage(host, session, endpointBase) {
  const base = endpointBase ?? (await platformBaseOf(host));
  const body = await consoleApi(host, "/console/v1/tokenplan/pool-usage", session, { base });
  return parsePoolUsage(body);
}

// ---------------------------------------------------------------------------
// 视图与 recoverAt（TS quota-plugin.ts senseNovaPoolsViews / senseNovaRecoverAt）
// ---------------------------------------------------------------------------

function servablePools(usage) {
  return (usage?.pools ?? []).filter((pool) => pool.modelIds.length > 0);
}

function windowPercent(win) {
  if (!win.limit || win.limit <= 0) return 0;
  return Math.round((win.remaining / win.limit) * 100);
}

function poolsViews(upstreamId, accountId, usage) {
  if (!usage?.pools?.length) return [];
  const pools = servablePools(usage);
  if (!pools.length) return [];
  const lots = pools
    .filter((pool) => pool.grantBalance > 0)
    .map((pool) => ({
      id: pool.id,
      sourceLabel: `${pool.name || pool.id} · 30 天到期`,
      remaining: pool.grantBalance,
      expiresAt: pool.nearestGrantExpiry ? pool.nearestGrantExpiry * 1000 : 0,
      status: pool.grantBalance > 0 ? "可用" : "已用尽",
    }));
  const remaining = lots.reduce((sum, lot) => sum + lot.remaining, 0);
  const windows = pools.flatMap((pool) => [
    {
      label: pool.name || pool.id,
      kind: "interval",
      remainingPercent: windowPercent(pool.window5h),
      resetsAt: pool.window5h.resetAt ? pool.window5h.resetAt * 1000 : 0,
    },
    {
      label: pool.name || pool.id,
      kind: "weekly",
      remainingPercent: windowPercent(pool.window7d),
      resetsAt: pool.window7d.resetAt ? pool.window7d.resetAt * 1000 : 0,
    },
  ]);
  const plan = usage.plan?.name ? `${usage.plan.name}：` : "";
  const nextExpiryAt = lots
    .map((lot) => lot.expiresAt)
    .filter((at) => at > 0)
    .sort((a, b) => a - b)[0] ?? 0;
  const expiring = lots
    .filter((lot) => lot.expiresAt > 0)
    .reduce((sum, lot) => sum + lot.remaining, 0);
  return [
    {
      upstreamId,
      accountId,
      balance: {
        available: remaining,
        total: 0,
        used: 0,
        unit: "credits",
        lots,
        nextExpiryAt,
        expiring,
        note: `${plan}活动积分 30 天到期；周期积分按 5 小时与 7 天窗口另算`,
      },
      ...(windows.length ? { tokenPlan: { windows } } : {}),
    },
  ];
}

function recoverAt(host, usage) {
  const pools = servablePools(usage);
  if (!pools.length) return null;
  const now = host.now();
  let exhausted = null;
  let soonest = null;
  for (const pool of pools) {
    for (const win of [pool.window5h, pool.window7d]) {
      const at = win.resetAt ? win.resetAt * 1000 : 0;
      if (!at || at <= now) continue;
      if (soonest === null || at < soonest) soonest = at;
      if (win.limit > 0 && win.remaining <= 0) {
        if (exhausted === null || at > exhausted) exhausted = at;
      }
    }
  }
  return exhausted ?? soonest;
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

// TS quota-plugin.ts stateOfError：抛出来的东西翻成状态。
function stateOfError(host, error) {
  if (error instanceof SenseNovaError) {
    if (error.kind === "auth" || error.kind === "forbidden") {
      return makeProbe("unauthorized", error.message);
    }
    if (error.kind === "rate") {
      // 上游说了多久之后再来就用它；没说，平台按自己的默认时长冷却。
      return makeProbe("rate_limited", error.message, {
        recoverAt: error.retryAfterMs === null ? null : host.now() + error.retryAfterMs,
      });
    }
    return makeProbe("unknown", `控制台没有返回结果：${error.message}`);
  }
  return makeProbe("unknown", `查询额度时抛出异常：${describeThrow(error)}`);
}

// ---------------------------------------------------------------------------
// 登录链（TS auth/login.ts loginSession / pkcePair 的平移）
// ---------------------------------------------------------------------------

function loginBody(user, password, challenge) {
  // is_encrypt=false：密码明文发。服务端两种都收，明文这条少一层依赖。
  return { username: user, password, challenge, is_encrypt: false };
}

function loginChallengeFrom(location) {
  try {
    return new URL(location).searchParams.get("login_challenge") ?? "";
  } catch {
    return "";
  }
}

function codeFrom(location) {
  try {
    return new URL(location).searchParams.get("code") ?? "";
  } catch {
    return "";
  }
}

// PKCE 由宿主标准 OAuth 核心生成（x/oauth2 的 S256），插件不再自己随机/哈希。
async function pkcePair(host) {
  const pair = await host?.oauth?.pkce?.();
  if (!pair?.verifier || !pair?.challenge) {
    throw new SenseNovaError("config", "宿主未提供 host.oauth.pkce，无法生成 PKCE", 500);
  }
  return { codeVerifier: pair.verifier, codeChallenge: pair.challenge };
}

function oauthFailure(err) {
  const message = String(err?.message ?? err);
  const status = Number(/\(status (\d+)\)/.exec(message)?.[1] ?? 0);
  const code = /: ([A-Za-z0-9_.-]+)$/.exec(message)?.[1] ?? "";
  return { message, status, code };
}

function classifyOAuth(err, what) {
  const { message, status, code } = oauthFailure(err);
  if (status > 0) return classify(status, code ? { error: code } : {}, what);
  return new SenseNovaError("upstream", `${what}：${message}`, 502);
}

async function authorizationUrlFor(host, platformBase, codeChallenge, state) {
  return host.oauth.authorizationUrl({
    authorizationEndpoint: `${platformBase}/oauth2/auth`,
    clientId: CLIENT_ID,
    redirectUri: platformBase,
    state,
    codeChallenge,
    codeChallengeMethod: "S256",
    responseType: "code",
    scope: "openid offline offline_access",
    extraParams: { lang: "zh-CN" },
  });
}

// 发一个请求，把跳转发成「不自动跟」（TS auth/http.ts hop）。
async function hop(host, url, init = {}) {
  return fetch(url, {
    method: init.method ?? "GET",
    headers: {
      Accept: "application/json, text/html",
      ...(init.headers ?? {}),
    },
    body: init.body,
    redirect: "manual",
  });
}

async function readJsonFrom(r) {
  const text = await r.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { message: text.slice(0, 200) };
  }
}


// 跟着登录的尾巴走到授权码出现为止（TS auth/login.ts followToCode）。
async function followToCode(host, start, jar) {
  let url = start;
  for (let step = 0; step < 8; step++) {
    const r = await hop(host, url, { headers: { Cookie: jarForUrl(jar, url) } });
    jarRemember(jar, r, url);
    const location = headerGet(r.headers, "location");
    if (!location) {
      // 没有跳转就是走到了尽头：地址里带 code 就是成了。
      return codeFrom(url);
    }
    url = location;
    const code = codeFrom(url);
    if (code) return code;
  }
  return "";
}

// 授权码换 token（TS auth/login.ts exchangeCode）；PKCE 校验/表单编码走宿主核心。
async function exchangeCode(host, code, codeVerifier, state) {
  const platformBase = await platformBaseOf(host);
  try {
    return await host.oauth.exchangeCode({
      tokenUrl: `${platformBase}/oauth2/token`,
      code,
      redirectUri: platformBase,
      codeVerifier,
      clientId: CLIENT_ID,
      extraParams: { state },
      headers: { Accept: "application/json" },
    });
  } catch (err) {
    throw classifyOAuth(err, "换 token 失败");
  }
}

// 用 refresh_token 换一份新会话并落库（TS auth/refresh.ts refreshSession）。
async function refreshSession(host, session, accountId) {
  const platformBase = await platformBaseOf(host);
  let token;
  try {
    token = await host.oauth.refresh({
      tokenUrl: `${platformBase}/oauth2/token`,
      refreshToken: session.refreshToken,
      clientId: CLIENT_ID,
      headers: { Accept: "application/json" },
    });
  } catch (err) {
    throw classifyOAuth(err, "刷新会话失败");
  }
  const now = host.now();
  const next = {
    ...session,
    accessToken: token.accessToken,
    refreshToken: token.refreshToken || session.refreshToken,
    expiresAtMs: now + Math.max(60, Number(token.expiresIn || 3600)) * 1000,
    obtainedAtMs: now,
  };
  await saveSession(host, { ...next, accountId });
  return next;
}

// 换一份会话，不落库（TS auth/login.ts loginSession）。
// `remember` 说的是密码留不留：面板那条路不留（flow.ts submit 传 false）。
async function loginSession(host, user, password, accountId, remember = true) {
  const platformBase = await platformBaseOf(host);
  const iamBase = await iamBaseOf(host);
  const storedRaw = await storedAccount(host, accountId);
  const creds = {
    user: user || storedRaw?.user || "",
    password: password || storedRaw?.password || "",
  };
  if (!creds.user || !creds.password) {
    throw new SenseNovaError("config", "没有配置 SenseNova 的账号密码（SENSENOVA_USER / SENSENOVA_PASSWORD）", 500);
  }

  const { codeVerifier, codeChallenge } = await pkcePair(host);
  const state = host.uuid().replaceAll("-", "").slice(0, 16);
  const cookies = newCookieJar();

  // 第 1 步：进 OAuth2 的门，门里给一个 login_challenge。
  const authUrl = await authorizationUrlFor(host, platformBase, codeChallenge, state);
  const r1 = await hop(host, authUrl);
  jarRemember(cookies, r1, authUrl);
  const firstLocation = headerGet(r1.headers, "location");
  if (!firstLocation) {
    throw new SenseNovaError("upstream", "登录失败：OAuth2 的入口没有给出跳转地址");
  }
  const challenge = loginChallengeFrom(firstLocation);
  if (!challenge) {
    throw new SenseNovaError("upstream", "登录失败：跳转地址里没有 login_challenge");
  }

  // 第 2 步：账号密码换一个「继续登录」的地址。
  const r2 = await fetch(`${iamBase}/iam/authn/v1/auth/nova/login`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(loginBody(creds.user, creds.password, challenge)),
  });
  const body2 = await readJsonFrom(r2);
  const status2 = Number(r2.status ?? 0);
  const record = jsonObjectOf(body2);
  if (status2 < 200 || status2 >= 300) {
    throw classify(status2, body2, "登录失败");
  }
  if (!record?.redirect) {
    throw new SenseNovaError("upstream", "登录失败：身份服务没有返回继续登录的地址");
  }

  // 第 3 步：跟着那个地址走完同意页，最后带着授权码回来。
  const code = await followToCode(host, String(record.redirect), cookies);
  if (!code) {
    throw new SenseNovaError("upstream", "登录失败：走完登录流程没有拿到授权码");
  }

  // 第 4 步：授权码换 token。
  const tokens = await exchangeCode(host, code, codeVerifier, state);
  const now = host.now();
  const session = {
    cookie: jarAll(cookies),
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    expiresAtMs: now + Math.max(60, Number(tokens.expiresIn || 3600)) * 1000,
    obtainedAtMs: now,
    username: creds.user,
  };
  // 账号密码也存一份：.env 不在了还能登录。面板那条路不留密码。
  const stored = storedRaw ? normalizeCredential(storedRaw) : null;
  await storeSet(host, credentialKey(accountId), {
    user: creds.user,
    password: remember ? creds.password : "",
    apiKey: stored?.apiKey ?? null,
  });
  return session;
}

// ---------------------------------------------------------------------------
// 钩子面
// ---------------------------------------------------------------------------

// host 是宿主安装的全局原语对象，钩子调用期直接读 globalThis.host；
// 未绑定的调用直接归 unknown 并记日志，不 reject（同 tokenrhythm 已定形）。
function currentHost() {
  const g = globalThis.host;
  return g && typeof g === "object" ? g : null;
}

function acctOfCtx(ctx, input) {
  // identity comes only from the host-bound ctx because input is caller data
  const accountId = String(ctx?.account?.id ?? "");
  const platformId = String(ctx?.platform?.platformId ?? "");
  return {
    accountId,
    id: accountId,
    platform: platformId,
    upstreamId: platformId,
    kind: ctx?.platform?.kind ?? "",
    baseUrl: ctx?.platform?.baseUrl ?? "",
    label: ctx?.platform?.label ?? "",
    region: input?.region,
  };
}

function acctOf(acct) {
  const accountId = String(acct?.accountId ?? acct?.id ?? "");
  const upstreamId = String(acct?.platform ?? acct?.upstreamId ?? accountId);
  return { accountId, upstreamId };
}

// TS QuotaPlugin.probe(account)：账号身份走 ctx.account.id，平台走
// ctx.platform；input 不带身份字段。
export async function quotaProbe(ctx, input) {
  const host = currentHost();
  const { accountId, upstreamId } = acctOf(acctOfCtx(ctx, input));
  if (!host) {
    return makeProbe("unknown", "宿主未绑定 host，无法查询积分池");
  }
  try {
    // 没有会话：用户还没登录。那不是控制台拒了什么，是没人去问。
    const session = await loadSession(host, accountId);
    if (!session) return makeProbe("missing", "账号上没有控制台会话，无法查询积分池");

    let usage;
    // 积分池在控制台上，控制台的地址是本插件自己的事（与推理地址无关）。
    try {
      usage = await poolUsage(host, session);
    } catch (e) {
      return stateOfError(host, e);
    }

    const pools = servablePools(usage);
    const grantTotal = pools.reduce((sum, pool) => sum + pool.grantBalance, 0);
    // 所有能服务模型的池子都扣不动了，才是「用尽」。
    if (pools.length && pools.every((pool) => totalRemaining(pool) <= 0)) {
      return makeProbe("no_quota", `积分池全部用尽：${pools.length} 个池子均无可用额度`, {
        recoverAt: recoverAt(host, usage),
      });
    }
    return makeProbe("ok", `积分池 ${pools.length} 个，活动积分剩余 ${grantTotal}`, {
      views: poolsViews(upstreamId, accountId, usage),
    });
  } catch (e) {
    // 不许 reject：翻不动的都归 unknown（TS quota-plugin-registry.ts probe 注释）。
    const message = `查询额度时抛出异常：${describeThrow(e)}`;
    try {
      host.log?.warn?.(`[sensenova] quotaProbe ${accountId}: ${message}`);
    } catch {}
    return makeProbe("unknown", message);
  }
}

// login 钩子（TS auth/flow.ts senseNovaLoginFlow）：面板账号密码登录链。
// begin 给一张只在面板里成立的 ticket；submit 用面板给的账号密码换会话
// （不写会话，commit 才写）；commit 落 store 并返回会话行键
// （TS commit 返回 providerSecretId(ctx.account.id)，即 session:provider:<id>）。
// 手动粘贴浏览器 Cookie 登录：拿浏览器里已经登好的会话 Cookie 走一次
// OAuth2 授权（不再经过账号密码），换到 accessToken / refreshToken 再落库。
async function sessionFromCookie(host, token, accountId) {
  const platformBase = await platformBaseOf(host);
  const raw = String(token ?? "").trim().replace(/^cookie\s*:\s*/i, "");
  const pairs = raw
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.includes("="));
  if (!pairs.length) throw new SenseNovaError("config", "缺少 Cookie。", 400);
  const jar = newCookieJar();
  const sub = new Map();
  for (const pair of pairs) {
    const index = pair.indexOf("=");
    if (index > 0) sub.set(pair.slice(0, index), pair.slice(index + 1));
  }
  jar.set(hostOf(platformBase), sub);
  const { codeVerifier, codeChallenge } = await pkcePair(host);
  const state = host.uuid().replaceAll("-", "").slice(0, 16);
  const authUrl = await authorizationUrlFor(host, platformBase, codeChallenge, state);
  const r1 = await hop(host, authUrl, { headers: { Cookie: jarForUrl(jar, authUrl) } });
  jarRemember(jar, r1, authUrl);
  const firstLocation = headerGet(r1.headers, "location");
  if (!firstLocation) {
    throw new SenseNovaError("auth", "粘贴的 Cookie 无效或已过期：授权入口没有给出跳转地址", 401);
  }
  let code = codeFrom(firstLocation);
  if (!code) {
    if (loginChallengeFrom(firstLocation)) {
      throw new SenseNovaError("auth", "粘贴的 Cookie 已失效：平台还要重新登录", 401);
    }
    code = await followToCode(host, firstLocation, jar);
  }
  if (!code) {
    throw new SenseNovaError("auth", "粘贴的 Cookie 无法完成登录：没有拿到授权码", 401);
  }
  const tokens = await exchangeCode(host, code, codeVerifier, state);
  const now = host.now();
  return {
    cookie: jarAll(jar) || pairs.join("; "),
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    expiresAtMs: now + Math.max(60, Number(tokens.expiresIn || 3600)) * 1000,
    obtainedAtMs: now,
    username: "",
  };
}

export const loginFlow = {
  method: "password",
  label: "账号密码",
  async begin(ctx, input) {
    const host = currentHost();
    const nowHost = host;
    return {
      method: "password",
      authorizationUrl: "",
      userCode: "",
      expiresAtMs: (nowHost?.now?.() ?? Date.now()) + 5 * 60_000,
      message: "在面板中填写账号与密码，然后点击「登录」。",
      // The password is never stored here (submit fixes remember=false), so declare it instead of letting the panel offer a remember toggle that does nothing
      rememberPassword: false,
      state: {},
    };
  },
  async submit(ctx, input) {
    const h = currentHost();
    const accountId = String(ctx?.account?.id ?? "");
    // 密码不留：会话留着，下次要密码的时候再问一次（TS flow.ts:44 传 false）。
    const session = await loginSession(h, input?.username ?? "", input?.password ?? "", accountId, false);
    // 推理用的 key 是用户自己填的：登录不碰它，只说清账号上有没有。
    const stored = await storedAccount(h, accountId);
    const hasKey = Boolean(stored?.apiKey);
    return { session, hasKey };
  },
  async importToken(ctx, input) {
    const h = currentHost();
    const token = input?.token;
    const accountId = String(ctx?.account?.id ?? "");
    const session = await sessionFromCookie(h, token, accountId);
    await saveSession(h, { ...session, accountId });
    return {
      ok: true,
      message: "Cookie 已导入。",
      credentialId: sessionKey(accountId),
      accountId,
    };
  },
  async commit(ctx, input) {
    const h = currentHost();
    // the host delivers the bare session as input.session because unwrapping
    // the submit result is the host's job, not this hook's
    const sess = input?.session ?? {};
    const accountId = String(ctx?.account?.id ?? "");
    await saveSession(h, { ...sess, accountId });
    return sessionKey(accountId);
  },
};


// §3 表的 credential.test/refresh 面：本插件在 TS 侧没有独立的 credential
// 钩子（refresh 走 auth/refresh.ts 的 refreshSession，会话状态由 quota 面给），
// 不导出——缺省即没有。refreshSession 逻辑已平移在内部，待宿主 refresh 钩子定稿再接。
