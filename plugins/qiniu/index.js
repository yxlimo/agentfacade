// plugins/qiniu/index.js — 七牛云额度插件（JS 形态）。
//
// 数据面照 TS 现行平移（源：旧 TS 版/lib/qiniu/，只读对照）：
//   config.ts        地址常量（推理 api.qnaigc.com、门户 portal.qiniu.com）
//   quota-plugin.ts  资源包视图、probe 的状态归约（missing/unauthorized/…）
//   quota.ts         门户信封解析、资源包字段映射、失败归类（不抛）
//   account.ts       门户 cookie 的 store 键（pluginFieldOf 的行）
// IO 只经宿主原语：fetch（返回标准 Response）/ host.store / host.log / host.now / host.uuid。
// 本模块不碰 process/require 全局，不直接连库。
//
// 插件契约（方案 §3）：manifest + 钩子。开放平台无自有 kind（缺省走
// openai），本插件只填 quota 数据面；kind 字段不导出（缺省即没有）。
// 七牛没有登录链（TS index.ts 只登记 quota），故不导 loginFlow。
//
// 形状裁决（全部以 TS 为准）：
// - login 字段不声明：TS 无 login（index.ts:12-16 apply 只 ctx.quota）。
// - inferWith 是 "api_key"：推理走 openai kind 的 Bearer key（推理 key 与
//   门户 cookie 是两段，互换不得，account.ts:5-9）。
// - QuotaProbe 状态集是 TS 的七态；本插件产出 ok/no_quota/unauthorized/
//   rate_limited/missing/unknown，从不产出 blocked（TS 也从不）。
// - 视图照 TS Qiniu：credits 格（资源包 total/used/remaining/lots/note），
//   单位 k tokens 不换算、不跟别家相加。不产出 balance/tokenPlan 格。
// - probe 只认门户 cookie 字段：没填直接 missing（TS quota-plugin.ts:88-89）。
//   门户查询本身不抛：fetchQiniuQuota 的失败归类原样平移（quota.ts:109-171）。

export const manifest = {
  id: "qiniu",
  api: "^1",
  version: "1.1.0",
  // 开放平台无自有 kind（缺省走 openai）：不声明 platforms[]（宿主契约：
  // platforms 条目必带 kind，纯 quota 面插件不注册平台行）。inferWith 与
  // allowedHosts 由 quota 面承载；无登录链。
  // §3 表：quota.probe 的声明面（id/baseUrls/label/fields）。
  quota: {
    // TS quota-plugin-id.ts QINIU_QUOTA_PLUGIN_ID（与平台 id 同字面，来源不同）。
    id: "qiniu",
    // TS QuotaPlugin.baseUrls（quota-plugin.ts:83）：认的是平台行推理地址。
    baseUrls: ["https://api.qnaigc.com/v1"],
    label: "七牛云资源包",
    // TS fields（quota-plugin.ts:85）：门户 cookie 一段。name 是 store 键后缀
    // （account.ts QINIU_ACCOUNT_FIELD="account"），label 是面板名字。
    fields: [{ name: "account", label: "额度 Cookie", secret: true }],
    // 推理凭据：api_key（openai kind 工厂 inferWith）。
    inferWith: "api_key",
    // 实际请求的域：推理 api.qnaigc.com + 门户 portal.qiniu.com（TS config.ts 两地址）。
    allowedHosts: ["api.qnaigc.com", "portal.qiniu.com"],
  },
  configFields: [
    { key: "QINIU_PORTAL_BASE", label: "门户地址", type: "string" },
  ],
};

// ---------------------------------------------------------------------------
// 地址（TS config.ts；无 env 覆写，代码里定死）
// ---------------------------------------------------------------------------

const PORTAL_BASE = "https://portal.qiniu.com";
// host.config.get 覆盖键（测试/本地假上游用；默认值仍是上面的生产门户地址）。
const PORTAL_BASE_KEY = "QINIU_PORTAL_BASE";
const RESPACK_PATH = "/api/proxy/finance/janus/api/proxy/respack/v1/respack/month-overview";
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

// TS account.ts QINIU_ACCOUNT_FIELD / plugin-credentials.ts pluginFieldOf 的行键。
const ACCOUNT_FIELD = "account";
const credentialKey = (accountId) => `key:provider:${accountId}:${ACCOUNT_FIELD}`;

// ---------------------------------------------------------------------------
// 小工具（TS 原样平移）
// ---------------------------------------------------------------------------

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// TS quota.ts numberOf：门户的量是字符串，转成数字；认不出来就是 0。
function numberOf(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  const text = String(value ?? "").trim();
  if (!text) return 0;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : 0;
}

// TS quota.ts secondsToMs：平台报的是秒，这里换成毫秒。
function secondsToMs(value) {
  const seconds = numberOf(value);
  return seconds ? Math.round(seconds * 1000) : 0;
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

// TS quota.ts retryAfterOf：Retry-After 是秒；没有、或者读不成一个正数，就是「没说」。
function retryAfterOf(headers) {
  const seconds = Number(String(headerGet(headers, "retry-after") ?? "").trim());
  return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : null;
}

// ---------------------------------------------------------------------------
// store 原语（TS pluginFieldOf 的平移）
// ---------------------------------------------------------------------------

async function storeGet(host, key) {
  // The only key this plugin reads is its provider credential, which
  // lives in host.store.secrets under kind account
  const v = await host.store.secrets.get(key);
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

// TS plugin-credentials.ts pluginFieldOf：行里只放一个值，形状是 {"value":"..."}。
// 空字段名一律当没有（本插件字段名恒为 "account"，仅平移语义）。
async function portalCookieOf(host, accountId) {
  const stored = await storeGet(host, credentialKey(accountId));
  return String(isPlainObject(stored) ? (stored.value ?? "") : "").trim();
}

// ---------------------------------------------------------------------------
// 门户资源包（TS quota.ts parseRespackOverview / fetchQiniuQuota 的平移）
// ---------------------------------------------------------------------------

function parseRespackOverview(body) {
  if (!isPlainObject(body)) return [];
  const envelope = body;
  // 门户的信封上带一个业务码：不是 200 就不是我们要的东西。
  if (envelope.code !== undefined && Number(envelope.code) !== 200) return [];
  const data = isPlainObject(envelope.data) ? envelope.data : undefined;
  const records = data?.records;
  if (!Array.isArray(records)) return [];
  const out = [];
  for (const raw of records) {
    if (!isPlainObject(raw)) continue;
    const row = raw;
    const itemCode = String(row.item_code ?? row.itemCode ?? "").trim();
    const itemName = String(row.item_name ?? row.itemName ?? "").trim();
    const zoneName = String(row.zone_name ?? row.zoneName ?? "").trim();
    // 名字与编号都没有的行不是一个包：认不出来就别报。
    if (!itemCode && !itemName) continue;
    out.push({
      itemCode,
      itemName,
      zoneName,
      total: numberOf(row.total_surplus),
      used: numberOf(row.month_used),
      remaining: numberOf(row.month_remain),
      unit: String(row.respack_unit ?? row.respackUnit ?? ""),
      // 平台报的是秒。
      updateTime: secondsToMs(row.update_time ?? row.updateTime),
    });
  }
  return out;
}

// 问门户要这个账号的资源包。不抛：每一种失败都是一种能说清楚的回答。
async function fetchQiniuQuota(host, cookie, endpointBase = PORTAL_BASE) {
  const credential = String(cookie ?? "").trim();
  if (!credential) {
    return { ok: false, reason: "unknown", status: 0, message: "没有门户 cookie", retryAfterMs: null };
  }
  const url = new URL(`${RESPACK_PATH}?page=1&page_size=10`, endpointBase).toString();
  try {
    const res = await fetch(url, {
      headers: {
        Cookie: credential,
        Accept: "*/*",
        "User-Agent": USER_AGENT,
      },
    });
    const status = Number(res.status ?? 0);
    if (status < 200 || status >= 300) {
      if (status === 401 || status === 403) {
        return { ok: false, reason: "unauthorized", status, message: `门户拒了这份 cookie（HTTP ${status}）`, retryAfterMs: null };
      }
      if (status === 429) {
        return {
          ok: false,
          reason: "rate_limited",
          status,
          message: "门户限流了（HTTP 429）",
          retryAfterMs: retryAfterOf(res.headers),
        };
      }
      return { ok: false, reason: "unknown", status, message: `门户返回 HTTP ${status}`, retryAfterMs: null };
    }
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (!body || typeof body !== "object") {
      return { ok: false, reason: "unknown", status, message: "门户的回答读不出来", retryAfterMs: null };
    }
    const code = body.code;
    if (code !== undefined && Number(code) !== 200) {
      return {
        ok: false,
        reason: "unknown",
        status,
        message: `门户没有给额度（code ${String(code)}）`,
        retryAfterMs: null,
      };
    }
    const respacks = parseRespackOverview(body);
    if (!respacks.length) {
      return { ok: false, reason: "unknown", status, message: "门户没有给资源包", retryAfterMs: null };
    }
    return { ok: true, quota: { respacks, at: host.now() } };
  } catch (e) {
    return {
      ok: false,
      reason: "unknown",
      status: 0,
      message: `门户查询失败：${e instanceof Error ? e.message : String(e)}`,
      retryAfterMs: null,
    };
  }
}

// ---------------------------------------------------------------------------
// 视图（TS quota-plugin.ts qiniuQuotas 的平移）
// ---------------------------------------------------------------------------

function quotasViews(upstreamId, accountId, quota) {
  if (!quota || !quota.respacks.length) return [];
  const lots = quota.respacks.map((pack) => ({
    id: `${pack.itemCode}@${pack.zoneName}`,
    sourceLabel: `${pack.itemName} · ${pack.zoneName}（${pack.unit}）`,
    remaining: pack.remaining,
    // 资源包是预付的：没有到期这一说。
    expiresAt: 0,
    status: pack.remaining > 0 ? "可用" : "已用尽",
  }));
  const total = quota.respacks.reduce((sum, pack) => sum + pack.total, 0);
  const used = quota.respacks.reduce((sum, pack) => sum + pack.used, 0);
  const remaining = quota.respacks.reduce((sum, pack) => sum + pack.remaining, 0);
  // 单位是 k tokens：不换算，也不跟别家的口径相加（那是另一个数）。
  const unit = quota.respacks[0]?.unit ?? "";
  return [
    {
      upstreamId,
      accountId,
      balance: {
        available: remaining,
        total,
        used,
        unit,
        lots,
        nextExpiryAt: 0,
        expiring: 0,
        note: `资源包：${quota.respacks.length} 项，剩 ${remaining} ${unit}`,
      },
    },
  ];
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

async function cfgString(host, key, dflt) {
  const g = host?.config?.get;
  if (typeof g !== "function") return dflt;
  try {
    const v = await g(key);
    if (typeof v === "string") {
      const t = v.trim();
      return t === "" ? dflt : t;
    }
    if (v === null || v === undefined) return dflt;
    if (typeof v === "number" || typeof v === "boolean") return String(v);
    if (typeof v === "object" && typeof v.value === "string") {
      const t = v.value.trim();
      return t === "" ? dflt : t;
    }
    return dflt;
  } catch {
    return dflt;
  }
}
async function portalBaseOf(host) {
  const raw = await cfgString(host, PORTAL_BASE_KEY, PORTAL_BASE);
  return String(raw).replace(/\/+$/, "");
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
    return makeProbe("unknown", "宿主未绑定 host，无法查询资源包");
  }
  try {
    // 没填门户 cookie：用户还没填，不是门户拒绝了什么。
    const cookie = await portalCookieOf(host, accountId);
    if (!cookie) return makeProbe("missing", "账号上没有门户 cookie，无法查询资源包");

    const answer = await fetchQiniuQuota(host, cookie, await portalBaseOf(host));
    if (!answer.ok) {
      // 门户说的话原样带过去：状态码在日志与面板上是最有用的一句。
      // reason 直接就是状态（TS stateOfReason 恒等）。
      return makeProbe(answer.reason, answer.message, {
        // 限流才有「多久之后再来」：门户说了就用它，没说平台按默认时长冷却。
        recoverAt: answer.retryAfterMs === null ? null : host.now() + answer.retryAfterMs,
      });
    }

    const quota = answer.quota;
    const remaining = quota.respacks.reduce((sum, pack) => sum + pack.remaining, 0);
    const unit = quota.respacks[0]?.unit ?? "";
    const summary = `资源包：${quota.respacks.length} 项，剩余 ${remaining} ${unit}`;
    // 所有包都见底才算用尽 —— 还有一包剩着就还能走。
    if (quota.respacks.every((pack) => pack.remaining <= 0)) {
      // 数字全零，说的是「一包都不剩」：这时候面板要的是一句话，不是那几行零。
      return makeProbe("no_quota", `资源包全部用尽：${summary}`);
    }
    // 资源包不会自己长回来：见底了只能再买一个，没有「什么时候回来」这个时刻。
    return makeProbe("ok", summary, { views: quotasViews(upstreamId, accountId, quota) });
  } catch (e) {
    // 不许 reject：fetchQiniuQuota 已不抛，这里兜的是 store 等宿主原语抛错。
    const message = `查询额度时抛出异常：${e instanceof Error ? `${e.name}：${e.message}` : String(e)}`;
    try {
      host.log?.warn?.(`[qiniu] quotaProbe ${accountId}: ${message}`);
    } catch {}
    return makeProbe("unknown", message);
  }
}

// 七牛没有登录链（TS index.ts 只登记 quota）：不导 loginFlow，缺省即没有。
// 面板上填门户 cookie 走 quota.fields 声明的那一段（host.store 写
// key:provider:<id>:account 的 {"value": cookie}），本插件只读不写。
