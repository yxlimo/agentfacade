// plugins/intern-ai/index.js — 书生·端砚额度插件（JS 形态）。
//
// 数据面照 TS 现行平移（源：旧 TS 版/lib/intern-ai/，只读对照）：
//   config.ts        地址常量（SSO / Discovery 控制台 / 推理）与 client id
//   quota-plugin.ts  墨点视图、blocked/no_quota 归约、recoverAt、probe 状态归约
//   quota.ts         余额与批次的解析（墨点、窗口、批次）
//   platform.ts      控制台信封 {code,msg,data}、两样鉴权头、401 清会话、429 Retry-After
//   auth/*           会话键、错误分类、三段登录（公钥→账号密码→换码→换 token）、
//                    人机校验三值、importToken 回填、JWT ssoUid/exp 读取
//   login-flow.ts    method=token、begin 链接、submit 三段、commit 只交凭据 id、
//                    exchangeCode / importToken 两条旁路
// IO 只经宿主原语：fetch（返回标准 Response）/ host.store / host.log / host.now / host.uuid。
// 本模块不碰 process/require 全局，不直接连库。
//
// 插件契约（方案 §3）：manifest + 钩子。开放平台无自有 kind（缺省走
// openai），本插件只填 login/quota 数据面；kind 字段不导出（缺省即没有）。
//
// 形状裁决（全部以 TS 为准）：
// - login 是 TS 的 token（login-flow.ts:62 method:"token"）：面板主路是
//   「浏览器登完贴回 uaa-token」；submit 的账号密码三段必须带人机校验三值，
//   没给就停在 SSO 步（TS auth.ts 文件头结论）。本插件原样平移，不假装能绕。
// - inferWith 是 "api_key"：推理走 openai kind 的 Bearer key（Discovery key）。
// - QuotaProbe 状态集是 TS 的七态；本插件产出 blocked（access_status≠1，
//   quota-plugin.ts:204-207），这是与另外两家不同的地方。
// - 视图照 TS InternAi：credits 格（墨点 total=存活批次合计/used/remaining/lots/note）
//   + tokenPlan 格（一个「墨点」窗口，5h 当本轮、7d 当本周）。不产出 balance 格。
// - probe 只认已存会话：没会话直接 missing，不自动登录（TS quota-plugin.ts:181-182）。
// - RSA 加密密码需要 crypto 公钥加密：JS 插件无此原语时 submit 抛 config 错，
//   importToken/exchangeCode 两条旁路不受影响（见 loginFlow 注释）。这是
//   「有意偏离 TS」：TS 有 node:crypto.publicEncrypt，JS 宿主原语未定此面。

export const manifest = {
  id: "intern-ai",
  api: "^1",
  version: "1.1.0",
  // 开放平台无自有 kind（缺省走 openai）：不声明 platforms[]（宿主契约：
  // platforms 条目必带 kind，纯 quota 面插件不注册平台行）。推理凭据口径与
  // 出站白名单改由 quota 面承载（QuotaManifest.InferWith/AllowedHosts）。
  // §3 表：quota.probe 的声明面（id/baseUrls/label/fields）。
  quota: {
    // TS quota-plugin-id.ts INTERN_AI_CREDITS_PLUGIN_ID。
    id: "intern-ai-credits",
    // TS QuotaPlugin.baseUrls（quota-plugin.ts:178）：认的是平台行推理地址。
    baseUrls: ["https://discovery-api.intern-ai.org.cn/v1"],
    label: "书生·端砚墨点",
    // TS fields = []：查额度用登录会话，不另填凭据段（quota-plugin.ts:179）。
    fields: [],
    // 推理凭据：api_key（openai kind 工厂 inferWith；端砚的 Discovery key）。
    // 原 platforms 条目 inferWith，quota-only 后由 quota 面承载。
    inferWith: "api_key",
    // 实际请求的域：推理 discovery-api + 控制台 discovery + SSO sso.openxlab.org.cn
    // （TS config.ts 三地址；SSO API 与 SSO 同域）。原 platforms 条目 allowedHosts。
    allowedHosts: [
      "discovery-api.intern-ai.org.cn",
      "discovery.intern-ai.org.cn",
      "sso.openxlab.org.cn",
    ],
  },
  // 面板设置分段规则，原样平移（TS config-group.ts INTERN_AI_CONFIG_GROUPS）。
  configGroups: [{ prefix: "INTERN_AI_", group: "intern-ai" }],
  configFields: [
    { key: "INTERN_AI_SSO_BASE", label: "SSO 地址", type: "string" },
    { key: "INTERN_AI_SSO_API_BASE", label: "SSO API 地址", type: "string" },
    { key: "INTERN_AI_DISCOVERY_BASE", label: "Discovery 地址", type: "string" },
  ],
};

// ---------------------------------------------------------------------------
// 地址（TS config.ts；env 覆写形态在宿主侧，插件落默认值）
// ---------------------------------------------------------------------------

const SSO_BASE = "https://sso.openxlab.org.cn";
const SSO_API_BASE = "https://sso.openxlab.org.cn/gw/uaa-be";
const DISCOVERY_BASE = "https://discovery.intern-ai.org.cn";
// 配置覆盖键（TS config.ts 同名环境变量）：默认值同上，调用时经 host.config.get 读取。
const SSO_BASE_KEY = "INTERN_AI_SSO_BASE";
const SSO_API_BASE_KEY = "INTERN_AI_SSO_API_BASE";
const DISCOVERY_BASE_KEY = "INTERN_AI_DISCOVERY_BASE";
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
async function ssoBaseOf(host) {
  return configBase(host, SSO_BASE_KEY, SSO_BASE);
}
async function ssoApiBaseOf(host) {
  return configBase(host, SSO_API_BASE_KEY, SSO_API_BASE);
}
async function discoveryBaseOf(host) {
  return configBase(host, DISCOVERY_BASE_KEY, DISCOVERY_BASE);
}
const DISCOVERY_CLIENT_ID = "dagw07mkg1bazlxzoy31";
const TOKEN_COOKIE = "uaa-token";
// 浏览器 UA（TS auth/http.ts USER_AGENT）。平台对 UA 敏感，headless 会被判风控。
const USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36";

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

// TS jsonObjectOf 收窄的等价物：非对象读成 null。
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

// TS quota-plugin.ts platformTimeMs：平台按 UTC+8 报时刻，没带时区就按 +08:00 算。
function platformTimeMs(value) {
  const text = String(value ?? "").trim();
  if (!text) return 0;
  const zoned = /[Zz]$|[+-]\d{2}:?\d{2}$/.test(text) ? text : `${text.replace(" ", "T")}+08:00`;
  const parsed = Date.parse(zoned);
  return Number.isFinite(parsed) ? parsed : 0;
}

// ---------------------------------------------------------------------------
// 错误分类（TS auth/errors.ts classify / InternAiError 的平移）
// ---------------------------------------------------------------------------

class InternAiError extends Error {
  constructor(kind, message, status = 502) {
    super(message);
    this.name = "InternAiError";
    this.kind = kind;
    this.status = status;
    this.retryAfterMs = null;
  }
}

function classify(status, body, what) {
  const record = jsonObjectOf(body);
  const msg = String(record?.msg ?? record?.message ?? record?.error_description ?? record?.error ?? "").slice(0, 200);
  const msgCode = String(record?.msgCode ?? record?.code ?? "");
  const tail = msg ? `：${msg}` : "";

  // 人机校验单独一类：它不是「重试一下就好」，也不是「密码错了」。
  if (msgCode === "B0501" || /human verification/i.test(msg)) {
    return new InternAiError(
      "captcha",
      `${what}：需要人机校验（${msgCode || "B0501"}）${tail}。` +
        `这一步要在浏览器里点一次「确认您不是机器人」，把校验的三个值传进来。`,
      503,
    );
  }
  if (status === 401 || msgCode === "A0202") {
    return new InternAiError("auth", `${what}：会话无效或没带对（${msgCode || `HTTP ${status}`}）${tail}`, 503);
  }
  if (status === 403) {
    return new InternAiError("forbidden", `${what}：没有权限（HTTP 403）${tail}`);
  }
  if (status === 429) {
    return new InternAiError("rate", `${what}：被限流了（HTTP 429），稍后再试`);
  }
  if (status === 400 || status === 422 || msgCode === "A0101") {
    return new InternAiError("request", `${what}：请求被拒（${msgCode || `HTTP ${status}`}）${tail}`);
  }
  if (status === 404) {
    return new InternAiError("request", `${what}：接口不存在（HTTP 404）${tail}`);
  }
  return new InternAiError("upstream", `${what}：上游返回 ${msgCode || `HTTP ${status}`}${tail}`);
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

// TS auth/session.ts loadSession：有 token 才算数。
async function loadSession(host, accountId) {
  const raw = await storeGet(host, sessionKey(accountId));
  const record = jsonObjectOf(raw);
  if (!record?.token) return null;
  return { ...record, accountId };
}

async function saveSession(host, session) {
  await storeSet(host, sessionKey(session.accountId), {
    token: session.token,
    ssoUid: session.ssoUid,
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

// TS auth/session.ts StoredAccount {user,password,discoveryKey}。
async function storedAccount(host, accountId) {
  const raw = await storeGet(host, credentialKey(accountId));
  return jsonObjectOf(raw);
}

// TS login-flow.ts internAiHasKey：登录不碰 key，只说清账号上有没有。
async function hasKey(host, accountId) {
  const stored = await storedAccount(host, accountId);
  return Boolean(stored?.discoveryKey);
}

// ---------------------------------------------------------------------------
// 控制台信封（TS platform.ts consoleApi / consoleAuthHeaders 的平移）
// ---------------------------------------------------------------------------

function parseJsonBody(text) {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return { msg: text.slice(0, 200) };
  }
}

function pathnameOf(url) {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

// TS platform.ts withQuery：把查询参数拼到地址上，空的不拼。
function withQuery(url, query) {
  if (!query) return url;
  const parts = [];
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === "") continue;
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  }
  if (!parts.length) return url;
  return `${url}${url.includes("?") ? "&" : "?"}${parts.join("&")}`;
}

// 控制台接口要的两样鉴权：Bearer 与 Cookie 都带（TS platform.ts:73-82）。
function consoleAuthHeaders(token, session) {
  const headers = { Authorization: `Bearer ${token}` };
  if (session) {
    const parts = [`${TOKEN_COOKIE}=${token}`];
    const uid = session.ssoUid;
    if (uid) parts.push(`ssouid=${uid}`);
    headers.Cookie = parts.join("; ");
  }
  return headers;
}

// TS quota.ts consoleRoot： endpointBase 是默认那台就连前缀一起用；
// 是别处只取 origin。
function consoleRoot(endpointBase, discoveryBase) {
  return endpointBase === discoveryBase ? endpointBase : new URL(endpointBase).origin;
}

async function consoleApi(host, base, path, session, token, init = {}) {
  const method = init.method ?? "GET";
  const url = withQuery(`${base}${path}`, init.query);
  const r = await fetch(url, {
    method,
    headers: {
      Accept: "application/json",
      ...consoleAuthHeaders(token, session),
      ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(init.headers ?? {}),
    },
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const text = await r.text();
  const body = parseJsonBody(text);
  const status = Number(r.status ?? 0);

  if (status === 401) {
    // 会话没了就把会话清掉：留着它，下一次还是会拿它去撞同一堵墙。
    await clearSession(host, session.accountId);
    throw new InternAiError(
      "auth",
      `控制台接口 ${pathnameOf(url)}：会话已过期（HTTP 401），重新登录`,
      503,
    );
  }
  if (status < 200 || status >= 300) {
    const error = classify(status, body, `控制台接口 ${pathnameOf(url)} 失败`);
    // 429 会带 Retry-After（有时只写在正文里）：只在这一处补上。
    error.retryAfterMs = retryAfterMs(host, r.headers, text);
    throw error;
  }
  // 业务错误藏在信封里，状态码还是 200：code 必须一起看。
  const code = body?.code;
  if (typeof code === "number" && code !== 0) {
    if (code === -10002 || code === -10001) {
      // -10002 = 没认证；-10001 = 参数不对，但 token 过期时也报这个。
      throw classify(403, { ...(body ?? {}), code: undefined }, `控制台接口 ${pathnameOf(url)} 失败`);
    }
    throw new InternAiError(
      "request",
      `控制台接口 ${pathnameOf(url)} 返回 code=${code}：${String(body?.msg ?? "")}`,
    );
  }
  const data = body?.data;
  if (data !== undefined) return data;
  return body;
}

// ---------------------------------------------------------------------------
// 墨点（TS quota.ts parse* / balance / creditPacks 的平移）
// ---------------------------------------------------------------------------

function parseCreditWindow(name, raw) {
  const record = jsonObjectOf(raw);
  return {
    window: name,
    enabled: record?.enabled === true,
    limitCredits: num(record?.limit_credits),
    remainingCredits: num(record?.remaining_credits),
    usedCredits: num(record?.used_credits),
    nextRecoverAt: String(record?.next_recover_at ?? ""),
  };
}

function parseBalance(body) {
  const record = jsonObjectOf(body);
  const windows = jsonObjectOf(record?.usage_windows);
  const accessStatus = record?.access_status;
  return {
    availableCredits: num(record?.available_credits),
    activePackageCount: num(record?.active_package_count),
    window5h: parseCreditWindow("5h", windows?.["5h"]),
    window7d: parseCreditWindow("7d", windows?.["7d"]),
    used: num(record?.used),
    // null = 平台没报这个字段，不是 0。
    accessStatus: accessStatus === undefined || accessStatus === null ? null : num(accessStatus),
    rpmLimit: num(record?.rpm_limit),
    decisionRpmLimit: num(record?.decision_rpm_limit),
    tpmLimit: num(record?.tpm_limit),
    calculatedAt: String(record?.calculated_at ?? ""),
  };
}

function parseCreditPack(row) {
  const record = jsonObjectOf(row);
  const cycle = jsonObjectOf(record?.current_cycle);
  return {
    id: String(record?.pkg_id ?? ""),
    issuedAt: String(record?.issued_at ?? ""),
    cycleType: String(record?.cycle_type ?? ""),
    cycleStartAt: String(cycle?.start_at ?? ""),
    cycleEndAt: String(cycle?.end_at ?? ""),
    totalCredits: num(record?.total_credits),
    remainingCredits: num(record?.remaining_credits),
    status: String(record?.status ?? ""),
    incomeExpenseType: String(record?.income_expense_type ?? ""),
    remark: String(record?.remark ?? ""),
    effectiveAt: String(record?.effective_at ?? ""),
    expireAt: String(record?.expire_at ?? ""),
  };
}

// TS quota.ts balance：endpointBase 是 Discovery 那一台的根。
async function readBalance(host, session, token, endpointBase) {
  const discoveryBase = await discoveryBaseOf(host);
  const base = endpointBase ?? discoveryBase;
  const data = await consoleApi(host, consoleRoot(base, discoveryBase), "/api/tokenplan/v1/credits/balance", session, token);
  return parseBalance(data);
}

// TS quota.ts creditPacks。
async function readCreditPacks(host, session, token, endpointBase, query = {}) {
  const discoveryBase = await discoveryBaseOf(host);
  const base = endpointBase ?? discoveryBase;
  const data = await consoleApi(host, consoleRoot(base, discoveryBase), "/api/tokenplan/v1/credits/packages", session, token, {
    query,
  });
  const record = jsonObjectOf(data);
  const listed = Array.isArray(data) ? data : record?.packages;
  const rows = Array.isArray(listed) ? listed : [];
  return rows.map(parseCreditPack);
}

// ---------------------------------------------------------------------------
// 视图与状态（TS quota-plugin.ts internAiCreditsViews / blocked / recoverAt）
// ---------------------------------------------------------------------------

function windowPercent(win) {
  if (!win || !win.enabled) return 100;
  if (!(win.limitCredits > 0)) return 100;
  const percent = (win.remainingCredits / win.limitCredits) * 100;
  if (!Number.isFinite(percent)) return 100;
  return Math.max(0, Math.min(100, percent));
}

function creditsViews(upstreamId, accountId, credits) {
  const balance = credits.balance;
  if (!balance) return [];
  const packs = credits.packs ?? [];
  // 只有还在的批次算数：过期与作废的不算。
  const alive = packs.filter((pack) => pack.status === "available" || pack.status === "unused");
  const lots = alive.map((pack) => ({
    id: pack.id,
    sourceLabel: pack.remark || pack.cycleType || pack.id,
    remaining: pack.remainingCredits,
    expiresAt: platformTimeMs(pack.expireAt) || platformTimeMs(pack.cycleEndAt),
    // 一批墨点用完了就是用完了，不管平台还把它算不算「还在」。
    status:
      pack.remainingCredits > 0
        ? pack.status === "unused"
          ? "未使用"
          : "可用"
        : "已用尽",
  }));
  const total = alive.reduce((sum, pack) => sum + pack.totalCredits, 0);
  const rateLimit = balance.rpmLimit > 0 ? `，RPM ${balance.rpmLimit} / TPM ${balance.tpmLimit}` : "";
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
        available: balance.availableCredits,
        total,
        used: balance.used,
        unit: "credits",
        lots,
        nextExpiryAt,
        expiring,
        note: `墨点：余额 ${balance.availableCredits}${alive.length ? `，${alive.length} 个批次` : ""}${rateLimit}`,
      },
      tokenPlan: {
        windows: [
          {
            label: "墨点",
            kind: "interval",
            remainingPercent: windowPercent(balance.window5h),
            resetsAt: platformTimeMs(balance.window5h?.nextRecoverAt),
          },
          {
            label: "墨点",
            kind: "weekly",
            remainingPercent: windowPercent(balance.window7d),
            resetsAt: platformTimeMs(balance.window7d?.nextRecoverAt),
          },
        ],
      },
    },
  ];
}

// 平台说这个账号不能用了吗。access_status 的正常值是 1；null = 没报，不是不能用。
function isBlocked(balance) {
  const access = balance.accessStatus;
  return access !== null && access !== undefined && access !== 1;
}

// 窗口见底了，或者墨点用完了。
function isOutOfCredits(balance) {
  if (balance.availableCredits <= 0) return true;
  for (const win of [balance.window5h, balance.window7d]) {
    if (win.enabled && win.remainingCredits <= 0) return true;
  }
  return false;
}

// 什么时候回来：见底的窗口取较晚的（少一个都不行）；没说就退回最早到期的那一批。
function recoverAt(host, credits) {
  const balance = credits.balance;
  if (balance) {
    let exhausted = null;
    let sawExhausted = false;
    for (const win of [balance.window5h, balance.window7d]) {
      if (!win?.enabled || win.remainingCredits > 0) continue;
      sawExhausted = true;
      const at = platformTimeMs(win.nextRecoverAt);
      if (!at) continue;
      if (exhausted === null || at > exhausted) exhausted = at;
    }
    if (sawExhausted) return exhausted;
  }
  const packs = credits.packs ?? [];
  const alive = packs.filter((pack) => pack.status === "available" || pack.status === "unused");
  const now = host.now();
  let soonest = null;
  for (const pack of alive) {
    const at = platformTimeMs(pack.expireAt) || platformTimeMs(pack.cycleEndAt);
    if (!at || at <= now) continue;
    if (soonest === null || at < soonest) soonest = at;
  }
  return soonest;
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
  if (error instanceof InternAiError) {
    if (error.kind === "auth" || error.kind === "forbidden") {
      return makeProbe("unauthorized", error.message);
    }
    if (error.kind === "rate") {
      return makeProbe("rate_limited", error.message, {
        recoverAt: error.retryAfterMs === null ? null : host.now() + error.retryAfterMs,
      });
    }
    // captcha / config / request / upstream：都不是「额度」这件事的答案。
    return makeProbe("unknown", `端砚的控制台没有返回结果：${error.message}`);
  }
  return makeProbe("unknown", `查询额度时抛出异常：${describeThrow(error)}`);
}

// ---------------------------------------------------------------------------
// 登录（TS auth/sso.ts + auth/login.ts 的平移）
// ---------------------------------------------------------------------------

async function readJsonFrom(r) {
  const text = await r.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { message: text.slice(0, 200) };
  }
}

function isOkStatus(r) {
  const status = Number(r?.status ?? 0);
  return status >= 200 && status < 300;
}

// TS auth/sso.ts loginBody：type 1 = 邮箱，2 = 手机号。
function ssoLoginBody(account, encrypted) {
  return {
    account,
    password: encrypted,
    type: account.includes("@") ? "1" : "2",
    autoLogin: true,
  };
}

function captchaOf(input) {
  const extra = input?.extra ?? {};
  const captchaVerifyParam = extra.captchaVerifyParam;
  const sceneId = extra.sceneId;
  const prefix = extra.prefix;
  if (!captchaVerifyParam || !sceneId || !prefix) return undefined;
  return { captchaVerifyParam, sceneId, prefix };
}

function captchaHeaders(captcha) {
  if (!captcha) return {};
  return {
    captchaVerifyParam: captcha.captchaVerifyParam,
    sceneId: captcha.sceneId,
    prefix: captcha.prefix,
  };
}

// TS auth/sso.ts pemFromRawPublicKey。
function pemFromRawPublicKey(raw) {
  const body = String(raw).trim();
  if (body.includes("BEGIN")) return body;
  return `-----BEGIN PUBLIC KEY-----\n${body.replace(/(.{64})/g, "$1\n").trim()}\n-----END PUBLIC KEY-----`;
}

// TS auth/sso.ts encryptSecret：RSA(PKCS#1 v1.5) 加密 `{账号}||{密码}{unix 秒}`。
// JS 宿主未定 crypto 加密原语：有 host.crypto.encryptSecret（host 侧实现）才走这条；
// 没有就抛 config 错（有意偏离 TS，理由见文件头）。submit 不会假装成功。
function encryptSecret(host, pubKeyPem, account, secret) {
  if (typeof host?.crypto?.encryptSecret !== "function") {
    throw new InternAiError(
      "config",
      "宿主未提供 RSA 加密原语，无法走账号密码三段登录；请在浏览器里登完贴回 token（importToken）",
      500,
    );
  }
  return host.crypto.encryptSecret(pubKeyPem, `${account}||${secret}${Math.floor(host.now() / 1000)}`);
}

// 拿登录用的 RSA 公钥（TS auth/sso.ts ssoPublicKey）。
async function ssoPublicKey(host) {
  const ssoApiBase = await ssoApiBaseOf(host);
  const r = await fetch(`${ssoApiBase}/api/v1/cipher/getPubKey`, {
    method: "POST",
    headers: { "content-type": "application/json", Accept: "application/json", "User-Agent": USER_AGENT },
    body: JSON.stringify({ type: "login", from: "browser" }),
  });
  const body = await readJsonFrom(r);
  const raw = jsonObjectOf(jsonObjectOf(body)?.data)?.pubKey;
  if (!isOkStatus(r) || !raw) {
    throw classify(Number(r?.status ?? 0), body, "取登录公钥失败");
  }
  return pemFromRawPublicKey(String(raw));
}

// 账号密码换 SSO 会话 cookie（TS auth/sso.ts ssoLogin）。这一步要人机校验。
async function ssoLogin(host, account, password, captcha) {
  const ssoBase = await ssoBaseOf(host);
  const ssoApiBase = await ssoApiBaseOf(host);
  const pubKey = await ssoPublicKey(host);
  const encrypted = encryptSecret(host, pubKey, account, password);
  const r = await fetch(`${ssoApiBase}/api/v1/login/byAccount`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      Accept: "application/json",
      "User-Agent": USER_AGENT,
      Origin: ssoBase,
      Referer: `${ssoBase}/login`,
      ...captchaHeaders(captcha),
    },
    body: JSON.stringify(ssoLoginBody(account, encrypted)),
  });
  const body = await readJsonFrom(r);
  const record = jsonObjectOf(body);
  if (!isOkStatus(r) || record?.success === false || !record?.success) {
    throw classify(Number(r?.status ?? 0), body, "登录失败");
  }
  const cookie = cookieHeader(setCookiesOf(r));
  if (!cookie.includes(`${TOKEN_COOKIE}=`)) {
    throw new InternAiError("upstream", "登录失败：平台没有发回会话 cookie");
  }
  return cookie;
}

// 换一个应用授权码（TS auth/sso.ts ssoAuthorizationCode）。
async function ssoAuthorizationCode(host, cookie, clientId) {
  const ssoBase = await ssoBaseOf(host);
  const ssoApiBase = await ssoApiBaseOf(host);
  const r = await fetch(`${ssoApiBase}/api/v1/internal/auth`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      Accept: "application/json",
      "User-Agent": USER_AGENT,
      Cookie: cookie,
      Origin: ssoBase,
      Referer: `${ssoBase}/oauth`,
    },
    body: JSON.stringify({ clientId }),
  });
  const body = await readJsonFrom(r);
  const record = jsonObjectOf(body);
  const code = jsonObjectOf(record?.data)?.code ?? record?.code;
  if (!isOkStatus(r) || !code || code === 0) {
    throw classify(Number(r?.status ?? 0), body, "换授权码失败");
  }
  return String(code);
}

const DISCOVERY_AUTH_PATH = "/api/user-center/v1/users/auth";

// 授权码换 Discovery 子站的 token（TS auth/login.ts exchangeCode）。
async function exchangeCode(host, code) {
  const discoveryBase = await discoveryBaseOf(host);
  const r = await fetch(`${discoveryBase}${DISCOVERY_AUTH_PATH}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      Accept: "application/json",
      "User-Agent": USER_AGENT,
      Origin: discoveryBase,
      Referer: `${discoveryBase}/`,
    },
    body: JSON.stringify({ code }),
  });
  const body = await readJsonFrom(r);
  const token = jsonObjectOf(jsonObjectOf(body)?.data)?.token;
  if (!isOkStatus(r) || !token) {
    throw classify(Number(r?.status ?? 0), body, "Discovery 子站换 token 失败");
  }
  return String(token);
}

// 从 JWT 载荷里读一个字段（只解不验，TS auth/sso.ts ssoUidFromToken/tokenExpiryMs）。
function jwtPayload(host, token) {
  const parts = String(token ?? "").split(".");
  if (parts.length < 2) return null;
  try {
    if (typeof host?.crypto?.base64UrlDecode === "function") {
      return JSON.parse(host.crypto.base64UrlDecode(parts[1]));
    }
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    return JSON.parse(atob(padded));
  } catch {
    return null;
  }
}

function ssoUidFromToken(host, token) {
  const payload = jwtPayload(host, token);
  return String(payload?.jti ?? "");
}

// 登录并存会话（TS auth/login.ts login 的平移，落库方式见 loginFlow 注释）。
async function login(host, opts, accountId) {
  const storedRaw = await storedAccount(host, accountId);
  const creds = {
    user: opts?.user || storedRaw?.user || "",
    password: opts?.password || storedRaw?.password || "",
  };
  if (!creds.user || !creds.password) {
    throw new InternAiError("config", "没有配置 intern-ai 的账号密码（INTERN_AI_USER / INTERN_AI_PASSWORD）", 500);
  }

  const cookie = await ssoLogin(host, creds.user, creds.password, opts?.captcha);
  const code = await ssoAuthorizationCode(host, cookie, DISCOVERY_CLIENT_ID);
  const token = await exchangeCode(host, code);

  const session = {
    token,
    ssoUid: ssoUidFromToken(host, token),
    obtainedAtMs: host.now(),
    username: creds.user,
  };
  // TS login() 自己存会话与账号密码（login-flow.ts commit 只交 id，见文件头）。
  await saveSession(host, { ...session, accountId });
  await storeSet(host, credentialKey(accountId), {
    user: creds.user,
    password: creds.password,
    discoveryKey: storedRaw?.discoveryKey ?? null,
  });
  return session;
}

// 把已经在浏览器里拿到的 token 存进来（TS auth/login.ts importToken）。
async function importToken(host, token, accountId) {
  const stored = await loadSession(host, accountId);
  const session = {
    token,
    ssoUid: stored?.ssoUid ?? ssoUidFromToken(host, token),
    obtainedAtMs: stored?.obtainedAtMs ?? host.now(),
    username: stored?.username ?? "",
  };
  await saveSession(host, { ...session, accountId });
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
  const accountId = String(ctx?.account?.id ?? input?.accountId ?? "");
  const platformId = String(ctx?.platform?.platformId ?? input?.platform ?? "");
  return {
    accountId,
    id: accountId,
    platform: platformId,
    upstreamId: platformId,
    kind: ctx?.platform?.kind ?? input?.kind ?? "",
    baseUrl: ctx?.platform?.baseUrl ?? input?.baseUrl ?? "",
    label: ctx?.platform?.label ?? input?.label ?? "",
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
    return makeProbe("unknown", "宿主未绑定 host，无法查询墨点");
  }
  try {
    const session = await loadSession(host, accountId);
    if (!session) return makeProbe("missing", "账号上没有端砚的会话，无法查询墨点");
    // 墨点在 Discovery 的控制台上，只认登录换来的 token：推理用的那把 key 读不到它。
    const token = session.token;

    let balance;
    // 墨点在 Discovery 的控制台上，控制台的地址是本插件自己的事。
    try {
      balance = await readBalance(host, session, token);
    } catch (e) {
      return stateOfError(host, e);
    }

    // 批次是补充信息：问不到照样报余额，只是少几行批次。
    let packs = null;
    try {
      packs = await readCreditPacks(host, session, token);
    } catch (e) {
      try {
        host.log?.warn?.(`[intern-ai] 墨点批次查询失败：${e instanceof Error ? e.message : String(e)}`);
      } catch {}
    }

    const credits = { balance, packs };
    // 平台说这个账号不能用：那不是「额度用完了」，等窗口重置也回不来。
    if (isBlocked(balance)) {
      return makeProbe("blocked", `平台表示这个账号不可用（access_status=${String(balance.accessStatus)}）`, {
        recoverAt: recoverAt(host, credits),
      });
    }
    if (isOutOfCredits(balance)) {
      return makeProbe("no_quota", `墨点已用尽：余额 ${balance.availableCredits}`, {
        recoverAt: recoverAt(host, credits),
      });
    }
    const alive = (packs ?? []).filter((pack) => pack.status === "available" || pack.status === "unused");
    return makeProbe(
      "ok",
      `墨点余额 ${balance.availableCredits}${alive.length ? `，${alive.length} 个批次` : ""}`,
      { views: creditsViews(upstreamId, accountId, credits) },
    );
  } catch (e) {
    // 不许 reject：翻不动的都归 unknown（TS quota-plugin-registry.ts probe 注释）。
    const message = `查询额度时抛出异常：${describeThrow(e)}`;
    try {
      host.log?.warn?.(`[intern-ai] quotaProbe ${accountId}: ${message}`);
    } catch {}
    return makeProbe("unknown", message);
  }
}

// 面板上那句话。人机校验要人点，所以这里说的是「你去点，再把 token 给我」
// （TS login-flow.ts MESSAGE）。
const LOGIN_MESSAGE =
  `在浏览器里打开上面的链接登录，然后从开发者工具的 Cookie 里复制 uaa-token，贴回面板。` +
  `这一步要人自己点，服务器替不了。`;

// login 钩子（TS login-flow.ts internAiLoginFlow）：method=token。
// 与别家不同两处（TS 文件头）：① 落库不在 commit 里——submit 的 login() 自己
// 存会话（保住 obtainedAtMs），commit 只交凭据 id；② 人可以只贴回 token，
// exchangeCode/importToken 两条旁路登记在同一 flow 上。
// JS 插件的 loginFlow 形状照 TS 三步 + 两旁路平移（begin/submit/commit/
// exchangeCode/importToken），宿主分发时按此形状接，不是 §3 的 login(flow,cb) 二选一。
export const loginFlow = {
  method: "token",
  label: "书生·端砚",
  async begin(ctx, input) {
    const nowHost = currentHost();
    const ssoBase = await ssoBaseOf(nowHost);
    const nowMs = typeof nowHost?.now === "function" ? nowHost.now() : Date.now();
    return {
      method: "token",
      authorizationUrl: `${ssoBase}/login`,
      userCode: "",
      // 人在浏览器里登录、打开开发者工具、复制 token，都要时间：半小时够。
      expiresAtMs: nowMs + 30 * 60 * 1000,
      message: LOGIN_MESSAGE,
      state: {},
    };
  },
  async submit(ctx, input) {
    const h = currentHost();
    const accountId = String(ctx?.account?.id ?? "");
    const session = await login(
      h,
      { user: input?.username, password: input?.password, captcha: captchaOf(input) },
      accountId,
    );
    // 推理端点认的是 Discovery 那把 key：key 由用户自己在面板上填，登录
    // 不碰它，只说清账号上有没有。
    const keyReady = await hasKey(h, accountId);
    return { session, hasKey: keyReady };
  },
  // 会话由 login() 落库（见文件头）。这里只交凭据 id。
  async commit(ctx, input) {
    return sessionKey(String(ctx?.account?.id ?? ""));
  },
  // 授权码换凭据：浏览器里拿到 code，换成 Discovery 子站的 token 存上。
  async exchangeCode(ctx, input) {
    const h = currentHost();
    const accountId = String(ctx?.account?.id ?? "");
    const token = await exchangeCode(h, input?.code);
    await importToken(h, token, accountId);
    const keyReady = await hasKey(h, accountId);
    return {
      ok: true,
      message: keyReady
        ? "凭据已更新，推理用的 key 已就绪。"
        : "凭据已更新。账号上没有推理用的 API key，请在面板上填一把。",
      credentialId: sessionKey(accountId),
      accountId,
    };
  },
  // 回填 token：人机校验要人点，让人在浏览器里点完把 uaa-token 拿回来存上。
  async importToken(ctx, input) {
    const h = currentHost();
    const accountId = String(ctx?.account?.id ?? "");
    await importToken(h, input?.token, accountId);
    const keyReady = await hasKey(h, accountId);
    return {
      ok: true,
      message: keyReady
        ? "凭据已导入，推理用的 key 已就绪。"
        : "凭据已导入。账号上没有推理用的 API key，请在面板上填一把。",
      credentialId: sessionKey(accountId),
      accountId,
    };
  },
};


// §3 表的 credential.test/refresh 面：本插件在 TS 侧没有独立的 credential
// 钩子（会话状态由 quota 面给，token 过期靠 importToken 重贴），不导出。
