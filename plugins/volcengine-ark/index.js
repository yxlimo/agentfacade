// plugins/volcengine-ark/index.js — 火山方舟（Volcengine Ark）额度插件（JS 形态）。
//
// 官方事实（火山方舟文档）：
//   - 数据面推理：Base URL https://ark.cn-beijing.volces.com/api/v3，
//     Authorization: Bearer <ARK_API_KEY>；推理凭据由平台行与账号的 API Key 管。
//   - 管控面额度：Base URL https://ark.cn-beijing.volcengineapi.com/，
//     GetAFPUsage（Agent Plan）/ GetCodingPlanUsage（Coding Plan）。
//     这两个接口仅支持 Access Key 签名鉴权（HMAC-SHA256 V4），不接受
//     OAuth / SSO 会话，也不接受推理 API Key。因此本插件不导出 loginFlow
//     与 credential：额度只凭平台行上的 AccessKey ID / SecretAccessKey 查询。
//
// IO 只经宿主原语：fetch（返回标准 Response）/ host.store / host.config / host.log /
// host.now / host.crypto（sha256、hmacSha256）。本模块不碰 process/
// require/Node 标准库/定时器。
//
// 插件契约：manifest + quotaProbe。开放平台不导出 forward：推理走宿主通用
// 的 OpenAI 兼容方言转发。

export const manifest = {
  id: "volcengine-ark",
  api: "^1",
  version: "1.2.0",
  // 开放平台无自有 kind（缺省走 openai）：不声明 platforms[]（宿主契约：
  // platforms 条目必带 kind，纯 quota 面插件不注册平台行）。inferWith 与
  // allowedHosts 由 quota 面承载。
  quota: {
    id: "volcengine-ark-plan",
    baseUrls: [
      "https://ark.cn-beijing.volces.com/api/v3",
      "https://ark.cn-beijing.volces.com/api/plan/v3",
      "https://ark.cn-beijing.volces.com/api/coding/v3",
    ],
    label: "火山方舟套餐额度",
    fields: [
      { name: "access_key", label: "AccessKey ID", secret: false },
      { name: "secret_key", label: "SecretAccessKey", secret: true },
    ],
    inferWith: "api_key",
    allowedHosts: ["*.volces.com", "*.volcengineapi.com"],
  },
  configGroups: [{ prefix: "VOLCENGINE_ARK_", group: "volcengine-ark" }],
  configFields: [
    { key: "VOLCENGINE_ARK_BASE_URL", label: "推理地址", type: "string" },
    { key: "VOLCENGINE_ARK_OPENAPI_URL", label: "OpenAPI 地址", type: "string" },
    { key: "VOLCENGINE_ARK_OPENAPI_HOST", label: "OpenAPI Host", type: "string" },
    { key: "VOLCENGINE_ARK_REGION", label: "区域", type: "string" },
    { key: "VOLCENGINE_ARK_ACCESS_KEY", label: "AccessKey ID", type: "string", secret: true },
    { key: "VOLCENGINE_ARK_SECRET_KEY", label: "SecretAccessKey", type: "string", secret: true },
  ],
};

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

const OPENAPI_VERSION = "2024-01-01";
const VOLC_SERVICE = "ark";
const DEFAULT_REGION = "cn-beijing";

const MANIFEST_DEFAULT_BASE = "https://ark.cn-beijing.volces.com/api/v3";

// host.config 覆盖键（测试/本地假上游用；缺省落生产地址）。
const CFG_BASE_URL = "VOLCENGINE_ARK_BASE_URL";
const CFG_OPENAPI_URL = "VOLCENGINE_ARK_OPENAPI_URL";
const CFG_OPENAPI_HOST = "VOLCENGINE_ARK_OPENAPI_HOST";
const CFG_REGION = "VOLCENGINE_ARK_REGION";
const CFG_ACCESS_KEY = "VOLCENGINE_ARK_ACCESS_KEY";
const CFG_SECRET_KEY = "VOLCENGINE_ARK_SECRET_KEY";


const accessKeyKey = (accountId) => `key:provider:${accountId}:access_key`;
const secretKeyKey = (accountId) => `key:provider:${accountId}:secret_key`;

// ---------------------------------------------------------------------------
// 宿主绑定
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function nowOf(host) {
  const n = host && typeof host.now === "function" ? host.now() : Date.now();
  return Number.isFinite(Number(n)) ? Number(n) : Date.now();
}

function numberOf(v) {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function parseJson(text) {
  if (typeof text !== "string" || text.trim() === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// 标准 Response 面：状态读 res.status、正文经 text() 一次读出（body 只能消费一次）。
async function readBodyText(res) {
  return res ? await res.text() : "";
}
function headerGet(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") {
    const v = headers.get(name);
    return v == null ? null : String(v);
  }
  const lower = String(name).toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lower) return String(headers[k]);
  }
  return null;
}
function retryAfterMs(headers) {
  const raw = headerGet(headers, "retry-after");
  const seconds = Number(String(raw ?? "").trim());
  return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : null;
}
function describeThrow(e) {
  if (e && typeof e === "object" && typeof e.message === "string") return e.message;
  return String(e);
}
function trimSlash(s) {
  return String(s ?? "").trim().replace(/\/+$/, "");
}
function accountIdOf(ref) {
  return String(ref?.accountId ?? ref?.id ?? ref?.account_id ?? "");
}

async function cfgString(host, key, dflt) {
  let raw = null;
  try {
    raw = await host?.config?.get?.(key);
  } catch {
    raw = null;
  }
  if (typeof raw === "string") {
    const t = raw.trim();
    if (t !== "") return t;
  } else if (typeof raw === "number" || typeof raw === "boolean") {
    return String(raw);
  }
  return dflt;
}

async function storeGetJson(host, key) {
  try {
    // Both keys this reads are provider credentials in host.store.secrets
    const v = await host?.store?.secrets?.get?.(key);
    if (v == null) return null;
    if (typeof v === "string") {
      const parsed = parseJson(v);
      return parsed === null ? v : parsed;
    }
    return v;
  } catch {
    return null;
  }
}
function secretText(v) {
  if (v == null) return "";
  if (typeof v === "string") return v.trim();
  if (isPlainObject(v)) {
    const t = v.accessKeyId ?? v.access_key ?? v.value ?? v.secretAccessKey ?? v.secret_key;
    return typeof t === "string" ? t.trim() : "";
  }
  return "";
}

// ---------------------------------------------------------------------------
// 纯 JS SHA256 / HMAC-SHA256（宿主缺 hmacSha256 时的回退；非 Node crypto）
// ---------------------------------------------------------------------------

function utf8Bytes(text) {
  const s = String(text);
  const out = [];
  for (let i = 0; i < s.length; ) {
    const cp = s.codePointAt(i);
    i += cp > 0xffff ? 2 : 1;
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  }
  return out;
}

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function sha256BytesPure(msgBytes) {
  const rotr = (x, n) => ((x >>> n) | (x << (32 - n))) >>> 0;
  let h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const bytes = [...msgBytes];
  const bitLenHi = Math.floor(bytes.length / 536870912);
  const bitLenLo = (bytes.length * 8) >>> 0;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  for (let i = 3; i >= 0; i--) bytes.push((bitLenHi >>> (8 * i)) & 0xff);
  for (let i = 3; i >= 0; i--) bytes.push((bitLenLo >>> (8 * i)) & 0xff);
  const w = new Array(64);
  for (let off = 0; off < bytes.length; off += 64) {
    for (let i = 0; i < 16; i++) {
      const j = off + i * 4;
      w[i] = ((bytes[j] << 24) | (bytes[j + 1] << 16) | (bytes[j + 2] << 8) | bytes[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const s0 = (rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)) >>> 0;
      const s1 = (rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)) >>> 0;
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const S1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const t1 = (hh + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const t2 = (S0 + maj) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h = [
      (h[0] + a) >>> 0, (h[1] + b) >>> 0, (h[2] + c) >>> 0, (h[3] + d) >>> 0,
      (h[4] + e) >>> 0, (h[5] + f) >>> 0, (h[6] + g) >>> 0, (h[7] + hh) >>> 0,
    ];
  }
  const out = [];
  for (const word of h) {
    for (let i = 3; i >= 0; i--) out.push((word >>> (8 * i)) & 0xff);
  }
  return out;
}

function hmacSha256BytesPure(keyBytes, msgBytes) {
  let key = [...keyBytes];
  if (key.length > 64) key = sha256BytesPure(key);
  while (key.length < 64) key.push(0);
  const ipad = key.map((b) => b ^ 0x36);
  const opad = key.map((b) => b ^ 0x5c);
  return sha256BytesPure([...opad, ...sha256BytesPure([...ipad, ...msgBytes])]);
}

const bytesToHex = (bytes) => bytes.map((b) => (b & 0xff).toString(16).padStart(2, "0")).join("");

function hexToBytes(hex) {
  const out = [];
  for (let i = 0; i + 1 < hex.length; i += 2) out.push(parseInt(hex.slice(i, i + 2), 16) & 0xff);
  return out;
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function base64UrlToBytes(text) {
  const clean = String(text).replace(/-/g, "+").replace(/_/g, "/");
  const bytes = [];
  let acc = 0, bits = 0;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === "=") break;
    const v = B64.indexOf(ch);
    if (v < 0) continue;
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((acc >> bits) & 0xff);
    }
  }
  return bytes;
}

function digestToBytes(digest) {
  if (Array.isArray(digest) || digest instanceof Uint8Array) return [...digest].slice(0, 32);
  if (typeof digest === "string") {
    const t = digest.trim();
    if (/^[0-9a-fA-F]{64}$/.test(t)) return hexToBytes(t.toLowerCase());
    return base64UrlToBytes(t).slice(0, 32);
  }
  return null;
}

async function sha256BytesOf(host, text) {
  const fn = host?.crypto?.sha256;
  if (typeof fn === "function") {
    try {
      const v = fn.call(host.crypto, text);
      const digest = v && typeof v.then === "function" ? await v : v;
      const bytes = digestToBytes(digest);
      if (bytes && bytes.length === 32) return bytes;
    } catch {
      // 宿主原语不可用落纯 JS。
    }
  }
  return sha256BytesPure(utf8Bytes(text));
}

async function sha256HexOf(host, text) {
  return bytesToHex(await sha256BytesOf(host, text));
}

async function hmacSha256BytesOf(host, keyBytes, msgBytes) {
  const fn = host?.crypto?.hmacSha256;
  if (typeof fn === "function") {
    try {
      const v = fn.call(host.crypto, new Uint8Array(keyBytes), new Uint8Array(msgBytes));
      const digest = v && typeof v.then === "function" ? await v : v;
      const bytes = digestToBytes(digest);
      if (bytes && bytes.length === 32) return bytes;
    } catch {
      // 宿主原语不可用落纯 JS。
    }
  }
  return hmacSha256BytesPure(keyBytes, msgBytes);
}

// ---------------------------------------------------------------------------
// 火山 V4 签名（volc-sdk-golang base/sign.go GetSignRequest 的等价实现）
// ---------------------------------------------------------------------------

function pad2(n) {
  return String(n).padStart(2, "0");
}

function formatVolcXDate(ms) {
  const d = new Date(Number(ms));
  return (
    `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}` +
    `T${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}Z`
  );
}

function pctEncode(text) {
  const bytes = utf8Bytes(String(text));
  let out = "";
  for (const b of bytes) {
    const ok =
      (b >= 0x41 && b <= 0x5a) ||
      (b >= 0x61 && b <= 0x7a) ||
      (b >= 0x30 && b <= 0x39) ||
      b === 0x2d || b === 0x5f || b === 0x2e || b === 0x7e;
    out += ok ? String.fromCharCode(b) : "%" + b.toString(16).toUpperCase().padStart(2, "0");
  }
  return out;
}

function volcQueryString(params) {
  const keys = Object.keys(params).sort();
  return keys.map((k) => `${pctEncode(k)}=${pctEncode(params[k])}`).join("&");
}

async function volcAuthorization(host, ak, sk, region, action, bodyText, nowMs, openapiHost) {
  const xDate = formatVolcXDate(nowMs);
  const date = xDate.slice(0, 8);
  const contentSha = await sha256HexOf(host, bodyText);
  const query = volcQueryString({ Action: action, Version: OPENAPI_VERSION });
  const signedHeaders = "content-type;host;x-content-sha256;x-date";
  const canonicalHeaders =
    "content-type:application/json\n" +
    `host:${openapiHost}\n` +
    `x-content-sha256:${contentSha}\n` +
    `x-date:${xDate}\n`;
  const canonical = ["POST", "/", query, canonicalHeaders, signedHeaders, contentSha].join("\n");
  const scope = `${date}/${region}/${VOLC_SERVICE}/request`;
  const canonicalSha = await sha256HexOf(host, canonical);
  const toSign = ["HMAC-SHA256", xDate, scope, canonicalSha].join("\n");
  let key = await hmacSha256BytesOf(host, utf8Bytes(sk), utf8Bytes(date));
  for (const part of [region, VOLC_SERVICE, "request"]) {
    key = await hmacSha256BytesOf(host, key, utf8Bytes(part));
  }
  const signature = bytesToHex(await hmacSha256BytesOf(host, key, utf8Bytes(toSign)));
  return {
    xDate,
    contentSha,
    query,
    authorization:
      `HMAC-SHA256 Credential=${ak}/${scope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
}

// ---------------------------------------------------------------------------
// 地址 / 配置
// ---------------------------------------------------------------------------

async function baseUrlOf(host, ref) {
  const fromRef = ref?.baseUrl ?? ref?.base_url ?? ref?.baseURL ?? ref?.base;
  if (typeof fromRef === "string" && fromRef.trim() !== "") return fromRef.trim();
  try {
    const pbu = host?.platform?.()?.baseUrl;
    if (typeof pbu === "string" && pbu.trim() !== "") return pbu.trim();
  } catch {}
  return cfgString(host, CFG_BASE_URL, MANIFEST_DEFAULT_BASE);
}

async function regionOf(host, baseUrl) {
  try {
    const hostname = new URL(String(baseUrl)).hostname.toLowerCase();
    const labels = hostname.split(".");
    if (labels.length >= 4 && labels[0] === "ark" && labels[1]) return labels[1];
  } catch {
    // 落配置/默认。
  }
  const cfg = await cfgString(host, CFG_REGION, "");
  return cfg || DEFAULT_REGION;
}

async function openapiEndpointOf(host, region) {
  const base = await cfgString(host, CFG_OPENAPI_URL, `https://ark.${region}.volcengineapi.com`);
  let signHost = await cfgString(host, CFG_OPENAPI_HOST, "");
  if (signHost === "") {
    try {
      signHost = new URL(base).host;
    } catch {
      signHost = `ark.${region}.volcengineapi.com`;
    }
  }
  return { base, host: signHost };
}

// ---------------------------------------------------------------------------
// quotaProbe：控制面 AK/SK V4 签名查询套餐窗口
// ---------------------------------------------------------------------------

function makeProbe(state, message, extra = {}) {
  return {
    state,
    views: extra.views ?? [],
    recoverAt: extra.recoverAt ?? null,
    message,
  };
}

function windowSpec(level) {
  switch (String(level ?? "").trim().toLowerCase()) {
    case "session":
      return { label: "5 小时", kind: "interval", order: 0 };
    case "weekly":
      return { label: "本周", kind: "weekly", order: 1 };
    case "monthly":
      return { label: "本月", kind: "monthly", order: 2 };
    default:
      return null;
  }
}

function clampRemaining(usedPercent) {
  return Math.max(0, Math.min(100, Math.round(100 - usedPercent)));
}

function timeToMs(v) {
  if (typeof v === "string" && v.trim() !== "") {
    const t = Date.parse(v.trim());
    if (Number.isFinite(t)) return t;
  }
  const n = numberOf(v);
  if (n === null || n <= 0) return 0;
  return n > 1e11 ? Math.round(n) : Math.round(n * 1000);
}

function codingPlanWindows(result) {
  const r = isPlainObject(result) ? result : {};
  const list = Array.isArray(r.QuotaUsage) ? r.QuotaUsage : [];
  const collected = [];
  for (const item of list) {
    if (!isPlainObject(item)) continue;
    const spec = windowSpec(item.Level);
    if (!spec) continue;
    const used = numberOf(item.Percent);
    if (used === null) continue;
    collected.push({
      order: spec.order,
      label: spec.label,
      kind: spec.kind,
      remainingPercent: clampRemaining(used),
      resetsAt: timeToMs(item.ResetTimestamp),
    });
  }
  collected.sort((a, b) => a.order - b.order);
  return collected.map(({ order: _order, ...w }) => w);
}

function afpWindows(result) {
  const r = isPlainObject(result) ? result : {};
  const buckets = [
    ["session", r.AFPFiveHour],
    ["weekly", r.AFPWeekly],
    ["monthly", r.AFPMonthly],
  ];
  const out = [];
  for (const [level, b] of buckets) {
    if (!isPlainObject(b)) continue;
    const spec = windowSpec(level);
    let used = numberOf(b.Percent);
    if (used === null) {
      const n = numberOf(b.Used);
      let of = numberOf(b.Quota);
      if (of === null) of = numberOf(b.Total);
      if (n === null || of === null || of <= 0) continue;
      used = (n / of) * 100;
    }
    let reset = b.ResetTime;
    if (reset === undefined || reset === null || reset === "") reset = b.ResetTimestamp;
    out.push({
      label: spec.label,
      kind: spec.kind,
      remainingPercent: clampRemaining(used),
      resetsAt: timeToMs(reset),
    });
  }
  return out;
}

function isKeyErrorCode(code) {
  const c = String(code ?? "").toLowerCase();
  for (const w of ["accesskey", "signature", "accessdenied", "unauthorized", "forbidden", "credential", "authfailure"]) {
    if (c.includes(w)) return true;
  }
  return false;
}

function isThrottleCode(code) {
  const c = String(code ?? "").toLowerCase();
  for (const w of ["throttl", "ratelimit", "rate_limit", "toomanyrequests", "limit"]) {
    if (c.includes(w)) return true;
  }
  return false;
}

function preferredActionsOf(baseUrl) {
  try {
    const path = String(new URL(String(baseUrl)).pathname || "").replace(/\/+$/, "") + "/";
    if (path.startsWith("/api/coding/")) {
      return [
        { action: "GetCodingPlanUsage", plan: "Coding Plan" },
        { action: "GetAFPUsage", plan: "Agent Plan" },
      ];
    }
    if (path.startsWith("/api/plan/")) {
      return [
        { action: "GetAFPUsage", plan: "Agent Plan" },
        { action: "GetCodingPlanUsage", plan: "Coding Plan" },
      ];
    }
  } catch {
    // 非法 URL：两种套餐都试。
  }
  return [
    { action: "GetAFPUsage", plan: "Agent Plan" },
    { action: "GetCodingPlanUsage", plan: "Coding Plan" },
  ];
}

function parseActionReply(parsed, status) {
  const apiErr = parsed?.ResponseMetadata?.Error;
  if (isPlainObject(apiErr)) {
    return { apiError: { code: String(apiErr.Code ?? ""), message: String(apiErr.Message ?? "") } };
  }
  if (!(status >= 200 && status < 300)) return { httpError: status };
  return { result: parsed?.Result };
}

export async function quotaProbe(ctx, input) {
  const host = currentHost();
  const acct = acctOfCtx(ctx, input);
  const accountId = accountIdOf(acct);
  const upstreamId = String(acct?.platform ?? acct?.upstreamId ?? accountId);
  if (!host) {
    return makeProbe("unknown", "宿主未绑定 host，无法查询火山方舟额度");
  }
  try {
    let accessKey = secretText(await storeGetJson(host, accessKeyKey(accountId)));
    if (accessKey === "") accessKey = await cfgString(host, CFG_ACCESS_KEY, "");
    let secretKey = secretText(await storeGetJson(host, secretKeyKey(accountId)));
    if (secretKey === "") secretKey = await cfgString(host, CFG_SECRET_KEY, "");
    if (accessKey === "" || secretKey === "") {
      return makeProbe(
        "missing",
        "没有配置火山方舟 AccessKey ID / SecretAccessKey（控制面额度查询只支持 Access Key 签名鉴权）。",
      );
    }
    const baseUrl = await baseUrlOf(host, acct);
    const region = await regionOf(host, baseUrl);
    const openapi = await openapiEndpointOf(host, region);
    const nowMs = nowOf(host);
    const bodyText = "{}";
    const candidates = preferredActionsOf(baseUrl);
    let fallbackError = null;

    for (const candidate of candidates) {
      const signed = await volcAuthorization(
        host,
        accessKey,
        secretKey,
        region,
        candidate.action,
        bodyText,
        nowMs,
        openapi.host,
      );
      const url = `${trimSlash(openapi.base)}/?${signed.query}`;
      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "X-Date": signed.xDate,
          "X-Content-Sha256": signed.contentSha,
          Authorization: signed.authorization,
        },
        body: bodyText,
      });
      const status = res.status;
      const text = await readBodyText(res);
      const parsed = parseJson(text);
      if (status === 429) {
        const retryMs = retryAfterMs(res?.headers);
        return makeProbe("rate_limited", "火山方舟控制面被限流（HTTP 429）。", {
          recoverAt: retryMs === null ? null : nowMs + retryMs,
        });
      }
      const outcome = parseActionReply(parsed, status);
      if (outcome.apiError) {
        const { code, message } = outcome.apiError;
        if (status === 401 || status === 403 || isKeyErrorCode(code)) {
          return makeProbe(
            "unauthorized",
            `火山方舟控制面拒绝了 AccessKey（${code || `HTTP ${status}`}）：${message || "请检查 AK/SK 与 IAM 权限"}。`,
          );
        }
        if (isThrottleCode(code)) {
          const retryMs = retryAfterMs(res?.headers);
          return makeProbe("rate_limited", `火山方舟控制面限流（${code}）：${message}`, {
            recoverAt: retryMs === null ? null : nowMs + retryMs,
          });
        }
        fallbackError = makeProbe(
          "unknown",
          `火山方舟控制面返回错误（${code || `HTTP ${status}`}）：${message}`,
        );
        continue;
      }
      if (outcome.httpError) {
        if (status === 401 || status === 403) {
          return makeProbe("unauthorized", `火山方舟控制面鉴权失败（HTTP ${status}），请检查 AK/SK。`);
        }
        fallbackError = makeProbe("unknown", `火山方舟控制面答了 HTTP ${status}。`);
        continue;
      }
      const windows =
        candidate.action === "GetAFPUsage"
          ? afpWindows(outcome.result)
          : codingPlanWindows(outcome.result);
      if (windows.length === 0) {
        continue;
      }
      return makeProbe("ok", "", {
        views: [{ upstreamId, accountId, tokenPlan: { windows } }],
      });
    }
    if (fallbackError) return fallbackError;
    return makeProbe("missing", "火山方舟账号没有生效的 Agent Plan / Coding Plan 订阅（额度接口未返回窗口）。");
  } catch (e) {
    const message = `查询火山方舟额度时抛出异常：${describeThrow(e)}`;
    try {
      host.log?.warn?.(`[volcengine-ark] quotaProbe ${accountId}: ${message}`);
    } catch {
      // 日志失败不影响返回。
    }
    return makeProbe("unknown", message);
  }
}

