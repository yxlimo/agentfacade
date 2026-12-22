// plugins/minimax/index.js — MiniMax Code 模拟端插件（JS 形态，阶段3 首个）。
//
// 数据面照 TS 现行平移（源：旧 TS 版/lib/minimax/，只读对照）：
//   index.ts         登记面：login/health/credential/forward/startup 五个钩子
//   kind.ts          kind 数据面：kind/label/login/policies/baseUrl/inferWith
//                    与 quotas/outOfCredits/recoverAt 的快照读法（视图归宿主，本插件只产 health 快照格）
//   transport.ts     推理网关地址表、归因头（yy/x-timestamp/x-signature）、401 口径、错误分类
//   deliver.ts       请求重写（目标方言 Anthropic、model 覆盖、max_tokens 目录默认值、stream 透传）、
//                    平台拒绝的翻译（业务码/Retry-After/上游正文留痕）
//   health.ts        一轮扫描四格：积分明细/余额/套餐/积分开关（credit/details 只发一次）
//   credits.ts       余额与套餐额度字段映射、业务码鉴权失败集
//   points.ts        积分明细、workspace 选择、积分开关、签到签名请求构造（buildRequest）
//   checkin.ts       签到状态/领取、用户 id、streak 计算
//   credential.ts    面板「试一下/刷新一下」：只读会话状态，手动不换令牌
//   oauth/*          设备流（RFC 8628 + PKCE S256）、grant 校验、会话记录形状、临期换令牌口径
//   session.ts       启动无会话自登录（ensure/describe）
//   models.ts        静态目录（网关无 /models 路由，目录归代码）
//   hosts.ts         五张按区主机表 + 三层解析（自有设置 → 共享设置 → 区默认值）
// IO 只经宿主原语：host.http.fetch / host.store / host.config / host.log / host.now / host.uuid。
// 本模块不碰 fetch/process/require 全局做 IO（process 仅在归因头 os_name 处尝试读平台名，见偏离条）。
//
// 插件契约（方案 §3 + §4 走法 A）：manifest + 钩子；forward 走法 A 两面——
//   forward(req, emit)        整请求级自取：插件自己组 Anthropic 请求体与归因头，经
//                             host.http.fetch 发出，缓冲响应整段译成 ir 事件经 emit 回宿主。
//   forwardStream(req, frame, emit)  宿主 CallStream 逐帧喂已取到的上游 SSE 帧文本
//                             （宿主已剥 data: 前缀，strm.go），插件逐帧译成 ir 事件 JSON emit。
// 两面共用同一份 Anthropic 帧 → ir 事件译法（与 go/internal/dialect/anthropic.go 的流式译法对齐）。
// emit 的事件形状 = ir.Event 的 JSON 线形：{Kind:<序号>, Text/Usage/Stop/...}
// （Kind 序号以 go/internal/ir/ir.go EventKind iota 为准：KStart=0 KText=1 KThink=2
//  KThinkStart=3 KSig=4 KSealed=5 KToolStart=6 KToolArgs=7 KSearch=8 KAdvice=9
//  KStop=10 KUsage=11 KError=12 KAlive=13。）
export const manifest = {
  id: "minimax",
  api: "^1",
  version: "1.0.0",
  // TS kind.ts:143 kind、:144 label。
  kind: "minimax",
  label: "MiniMax Code",
  // TS kind.ts:145 login（device flow，oauth/login.ts:47 method）。
  login: "device",
  // TS kind.ts:149 inferWith：推理凭据即登录会话，没有第二把 key。
  inferWith: "session",
  // TS kind.ts:146 policies。
  policies: ["single", "fallback"],
  // TS kind.ts:147 baseUrl() = MINIMAX_UPSTREAM 去掉 /messages 后缀；默认区 cn 的
  // resolveHost 结果（transport.ts:43-45 INFER_HOSTS.cn、:79 MINIMAX_UPSTREAM）。
  defaultBaseUrl: "https://agent.minimax.cn/mavis/api/v1/llm/v1",
  // 本插件实际请求的全部域名（五张主机表并集，TS 出处逐行见下方地址表）：
  //   推理网关 agent.minimax.cn/.io（transport.ts:44-45）
  //   余额/套餐 api.minimax.cn / api.minimaxi.com（credits.ts:43-44）
  //   OAuth   account.minimax.cn/.io（oauth/endpoints.ts:11-12）
  //   积分矩阵 agent.minimax.cn/.io（points.ts:50-51，同推理网关域）
  //   积分开关 www.minimaxi.com / www.minimax.io（points.ts:56-57）
  //   签到网关 agent.minimaxi.com / agent.minimax.io（checkin.ts:40-41）
  allowedHosts: [
    "agent.minimax.cn",
    "agent.minimax.io",
    "agent.minimaxi.com",
    "api.minimax.cn",
    "api.minimaxi.com",
    "account.minimax.cn",
    "account.minimax.io",
    "www.minimaxi.com",
    "www.minimax.io",
  ],
  // 面板设置分段规则，原样平移（TS config-group.ts:7）。
  configGroups: [{ prefix: "MINIMAX_", group: "minimax" }],
};

// ---------------------------------------------------------------------------
// 有意偏离 TS（逐条；背景：插件无 fs/process/node:crypto/timer，IO 只经宿主原语）
// ---------------------------------------------------------------------------
// 1. 方言转换不在插件：TS deliver 用 convertRequest(body, 客户端方言, "anthropic")
//    把请求转成 Anthropic 面。本插件按 §3/§4 收纯数据面 req（model/input items/
//    stream/tools/账号引用，§5.1 归一面），只做 Anthropic 目标面重写：
//    model 覆盖、max_tokens 目录默认值（客户端方言非 anthropic 且没给上限时查目录）、
//    stream 透传；req.body 若已是目标面整包则在其上覆盖这三格。转换层在宿主（pipeline/dialect）。
// 2. 文件模式凭据源不平移：TS auth.ts 的 file 模式读桌面端 store 文件（只读、永不刷新）。
//    插件无 fs 原语，只认 host.store 里的会话（session:provider:<账号>，oauth 模式那一份）。
//    MINIMAX_AUTH_MODE=file 在插件面无对应物。
// 3. 归因签名 md5：优先 host.crypto.md5（宿主若提供）；没有则用本文件纯 JS MD5 实现
//    （与 node:crypto 的 md5 同结果，冒烟时用 node:crypto 对拍验证）。网关本身对归因头不设防
//    （transport.ts 头注：没有这组头也接受），故 ATTRIBUTION 关时不调 md5。
// 4. PKCE 的 sha256：优先 host.crypto.sha256；没有就抛配置错（同 intern-ai 的 RSA 前例）。
//    code_verifier 优先 host.crypto.randomBytes；没有则用 host.uuid() 拼（宿主侧 crypto/rand，
//    是现行宿主原语里唯一的随机源）。
// 5. JWT 载荷解码：纯 JS base64url → UTF-8 解码（优先 host.crypto.base64UrlDecode 若有）。
// 6. 等待类节奏：poll 的 slow_down 在 TS 里等 5s（oauth/login.ts:80）；ensure 的轮询间隔同理。
//    插件统一用宿主原语 host.sleep（受当前 hook 调用时限约束，超限/取消即 reject）；
//    缺少 host.sleep 视为宿主版本不兼容，明确抛配置错（不静默降级）。
//    请求路径永不换令牌的纪律不变（同 TS）。
// 7. 归因头 os_name：TS 用 process.platform。插件依次尝试全局 process.platform（桩/真宿主
//    若装了才有）、配置 MINIMAX_OS_NAME，最后 "unknown"。签到端点不校验这组归因头
//    （checkin.ts buildRequest 头注），os_name 是纯指纹面。
// 8. 时区偏移：TS 用运行进程本地时区（new Date().getTimezoneOffset()）。插件用 Date 的
//    getTimezoneOffset（纯计算，非 IO）；读不到时回 0。
// 9. health 返回 TS 快照格形状（balance/tokenPlan/balanceProbe/tokenPlanProbe/credits/
//    points/creditFallbackEnabled 四态结论照 vendorProbe），不产出 §5.1 后置的三格统一视图——
//    TS 现行 kind.quotas 正是从这一份快照格读出视图的，视图归一留宿主阶段2 决定。
// 10. forward() 走 host.http.fetch 的缓冲响应（宿主 fetch 整段读回）：响应整段内容译完才 emit，
//     无逐帧背压；流式主路是宿主 CallStream 逐帧喂 forwardStream（strm.go）。两面共用译法。
// 11. 上游拒绝文案的客户端抹洗（TS scrubForClient）：插件无抹洗原语，KError.Text 放经
//     gatewayErrorMessage 挑出的上游原文并截断 4000 字（同 TS 截断口径）；宿主落盘/回客户端
//     前须经其 log-scrub 面处理（§4 脱敏在宿主）。
// 12. kind.refresh（定时器换令牌）与 kind.benefits（签到）：§3 钩子表无此二面。
//     refresh 由宿主调度层承担（§4：只有定时 refresh 换，请求路径不换）；
//     benefits 函数照 TS 导出给宿主接线（未接线前不可达，见交付报告残留项）。
// 13. PING_MS 心跳不产：TS 由 deliverAnthropicStream 按 MINIMAX_PING_MS(默认15000) 在上游
//     长思考时给客户端发 ping；插件面由宿主管道承担（KAlive 格留宿主，帧译法对上游 ping 帧静默，
//     与 go dialect 流式译法一致）。

// ---------------------------------------------------------------------------
// 地址与常量（TS 真值；env 覆写经 host.config.get 在调用时读，缺省落表内默认）
// ---------------------------------------------------------------------------

const INFER_PATH = "/mavis/api/v1/llm/v1"; // transport.ts INFER_PATH
const INFER_HOSTS = {
  cn: `https://agent.minimax.cn${INFER_PATH}`,
  en: `https://agent.minimax.io${INFER_PATH}`,
};
const MINIMAX_API_HOSTS = { cn: "https://api.minimax.cn", en: "https://api.minimaxi.com" }; // credits.ts:42-45
const OAUTH_ORIGINS = { cn: "https://account.minimax.cn", en: "https://account.minimax.io" }; // oauth/endpoints.ts:10-13
const AGENT_HOSTS = { cn: "https://agent.minimax.cn", en: "https://agent.minimax.io" }; // points.ts:49-52
const WEB_HOSTS = { cn: "https://www.minimaxi.com", en: "https://www.minimax.io" }; // points.ts:55-58
const PUBLIC_GATEWAYS = { cn: "https://agent.minimaxi.com", en: "https://agent.minimax.io" }; // checkin.ts:39-42

const CREDIT_DETAILS_PATH = "/minimax-cloud/api/v1/credit/details"; // points.ts:61
const USER_EXTRA_PATH = "/matrix/api/v1/user/get_user_extra_info"; // points.ts:60
const FALLBACK_PATH = "/backend/account/token_plan_credit"; // points.ts:62
const SIGNIN_STATUS_PATH = "/minimax-cloud/api/v1/signin/status"; // checkin.ts:44
const SIGNIN_CLAIM_PATH = "/minimax-cloud/api/v1/signin/claim"; // checkin.ts:45
const USER_INFO_PATH = "/v1/api/user/info"; // checkin.ts fetchUserId

const BALANCE_PATH = "/account/query_balance"; // credits.ts:93
const TOKEN_PLAN_PATH = "/backend/account/token_plan/remains_percent"; // credits.ts:177

const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code"; // oauth/endpoints.ts DEVICE_GRANT
const DEFAULT_CLIENT_ID = "mcode-public"; // lib/account/credential.ts（oauth/endpoints.ts:15 可经 MINIMAX_CLIENT_ID 覆写）
const DEFAULT_AUDIENCE = "agent-backend"; // 同上 :16
const DEFAULT_SCOPES = ["agent.default"]; // 同上 :17
const REFRESH_BUFFER_MS = 5 * 60 * 1000; // oauth/endpoints.ts:44（MINIMAX_REFRESH_BUFFER_MS）
const AUTH_WARN_MS = 10 * 60 * 1000; // warn-ms.ts（MINIMAX_AUTH_WARN_MS）——插件面仅 credential 描述用
const DEVICE_POLL_INTERVAL_MS = 5000; // oauth/endpoints.ts:48
const DEVICE_POLL_TIMEOUT_MS = 300_000; // oauth/endpoints.ts:49
const WORKSPACE_TTL_MS = 60_000; // points.ts workspaceCache

const YY_SUFFIX = "ooui"; // transport.ts
const SIGNATURE_SALT = "I*7Cf%WZ#S&%1RlZJ&C2"; // transport.ts
const APP_VERSION_DEFAULT = "5.2.0"; // checkin.ts APP_VERSION（MINIMAX_APP_VERSION）

// ir.Event Kind 序号（go/internal/ir/ir.go EventKind iota）。
const K = {
  Start: 0, Text: 1, Think: 2, ThinkStart: 3, Sig: 4, Sealed: 5,
  ToolStart: 6, ToolArgs: 7, Search: 8, Advice: 9, Stop: 10, Usage: 11, Error: 12, Alive: 13,
};

// 模型目录（models.ts MINIMAX_MODELS，两条，output 128000 / context 1000000）。
const MINIMAX_MODELS = [
  { id: "MiniMax-M3.1-Flash", display_name: "MiniMax-M3.1-Flash", reasoning: true, tool_call: true, temperature: true, context: 1000000, output: 128000, effortOptions: ["default", "low", "medium", "high", "xhigh", "max"] },
  { id: "MiniMax-M3", display_name: "MiniMax-M3", reasoning: true, tool_call: true, temperature: true, context: 1000000, output: 128000, effortOptions: ["default", "low", "medium", "high", "xhigh", "max"] },
];

// TS credits.ts AUTH_FAILURE_CODES：只认有明确证据的几个业务码为鉴权失败。
const AUTH_FAILURE_CODES = new Set([1004, 1005, 2062]);

class MinimaxError extends Error {
  constructor(message, kind = "config", status = 500) {
    super(message);
    this.kind = kind;
    this.status = status;
  }
}

// TS oauth/session.ts Session 记录形状（host.store 的会话值）。
const sessionKey = (accountId) => `session:provider:${accountId}`;
const hasTokens = (raw) =>
  !!raw && typeof raw === "object" && Boolean(raw.accessToken) && Boolean(raw.refreshToken);

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const strField = (o, k) => (o && typeof o[k] === "string" ? o[k] : "");

// hosts.ts regionKey：只有字面 "en"（忽略大小写/空白）落国际区，其余一律 cn。
function regionKeyOf(region) {
  return String(region ?? "").trim().toLowerCase() === "en" ? "en" : "cn";
}
function regionLanguage(region) {
  return regionKeyOf(region) === "en" ? "en" : "zh";
}
const bareHost = (h) => String(h).replace(/\/+$/, "");

// --- 纯 JS MD5（node:crypto md5 的等价实现；输入输出均为字符串，UTF-8 编码） ---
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
function bytesToUtf8(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; ) {
    const b = bytes[i];
    let cp;
    let n;
    if (b < 0x80) { cp = b; n = 1; }
    else if ((b & 0xe0) === 0xc0) { cp = b & 0x1f; n = 2; }
    else if ((b & 0xf0) === 0xe0) { cp = b & 0x0f; n = 3; }
    else if ((b & 0xf8) === 0xf0) { cp = b & 0x07; n = 4; }
    else { cp = 0xfffd; n = 1; }
    for (let j = 1; j < n && i + j < bytes.length; j++) cp = (cp << 6) | (bytes[i + j] & 0x3f);
    i += n;
    out += cp > 0xffff
      ? String.fromCharCode(0xd800 + ((cp - 0x10000) >> 10), 0xdc00 + ((cp - 0x10000) & 0x3ff))
      : String.fromCharCode(cp);
  }
  return out;
}
const MD5_S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];
const MD5_K = [];
for (let i = 0; i < 64; i++) MD5_K.push(Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0);
function pureMd5Hex(text) {
  const bytes = utf8Bytes(text);
  const bitLenLo = (bytes.length * 8) >>> 0;
  const bitLenHi = Math.floor(bytes.length / 536870912) >>> 0; // len*8 / 2^32
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  for (let i = 0; i < 4; i++) bytes.push((bitLenLo >>> (8 * i)) & 0xff);
  for (let i = 0; i < 4; i++) bytes.push((bitLenHi >>> (8 * i)) & 0xff);
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const rotl = (x, c) => ((x << c) | (x >>> (32 - c))) >>> 0;
  const M = new Array(16);
  for (let off = 0; off < bytes.length; off += 64) {
    for (let j = 0; j < 16; j++) {
      const o = off + j * 4;
      M[j] = (bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16) | (bytes[o + 3] << 24)) >>> 0;
    }
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) { F = (B & C) | (~B & D); g = i; }
      else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
      else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
      else { F = C ^ (B | ~D); g = (7 * i) % 16; }
      const sum = (F + A + MD5_K[i] + M[g]) >>> 0;
      A = D; D = C; C = B;
      B = (B + rotl(sum, MD5_S[i])) >>> 0;
    }
    a0 = (a0 + A) >>> 0; b0 = (b0 + B) >>> 0; c0 = (c0 + C) >>> 0; d0 = (d0 + D) >>> 0;
  }
  let hex = "";
  for (const w of [a0, b0, c0, d0]) {
    for (let i = 0; i < 4; i++) hex += ((w >>> (8 * i)) & 0xff).toString(16).padStart(2, "0");
  }
  return hex;
}
// base64url 解码（JWT 载荷）：优先宿主原语，没有用纯 JS。
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function base64UrlDecodePure(text) {
  const clean = String(text).replace(/-/g, "+").replace(/_/g, "/");
  const bytes = [];
  let acc = 0, bits = 0;
  for (const ch of clean) {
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
  return bytesToUtf8(bytes);
}
function base64UrlEncodeBytes(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += B64[a >> 2] + B64[((a & 3) << 4) | (b >> 4)];
    if (i + 1 < bytes.length) out += B64[((b & 15) << 2) | (c >> 6)];
    if (i + 2 < bytes.length) out += B64[c & 63];
  }
  return out.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function formBody(pairs) {
  return pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join("&");
}

// ---------------------------------------------------------------------------
// 宿主绑定（同既有四家形状）：模块求值期无 host，宿主分发时经 __bindHost 或全局 host 注入。
// ---------------------------------------------------------------------------
let boundHost = null;
export function __bindHost(host) {
  boundHost = host;
}
function currentHost() {
  if (boundHost) return boundHost;
  const g = globalThis.host;
  return g && typeof g === "object" ? g : null;
}
function resolveHostArg(arg) {
  // loginFlow 三步在 TS 侧带宿主富对象 ctx；本插件各步允许首参直接给 host（既有四家形状），
  // 也允许只给纯数据 ctx（host 已绑定/全局）。认得出 fetch 的当 host，否则用已绑定的。
  if (arg && typeof arg === "object" && arg.http && typeof arg.http.fetch === "function") return arg;
  return currentHost();
}
function nowOf(host) {
  const v = host?.now?.();
  return Number.isFinite(v) ? v : Date.now();
}
async function sleepOf(ms, host = currentHost()) {
  const fn = host?.sleep;
  if (typeof fn !== "function") {
    throw new MinimaxError("宿主未提供 host.sleep 原语（宿主版本不兼容，无法等待）", "config", 500);
  }
  await fn.call(host, ms);
}
async function md5Of(host, text) {
  const fn = host?.crypto?.md5;
  if (typeof fn === "function") {
    const v = fn.call(host.crypto, text);
    return String(v && typeof v.then === "function" ? await v : v);
  }
  return pureMd5Hex(text);
}
async function cfgGet(host, key) {
  if (!host?.config?.get) return "";
  try {
    const v = await host.config.get(key);
    if (typeof v === "string") return v;
    if (v === null || v === undefined) return "";
    if (typeof v === "number" || typeof v === "boolean") return String(v);
    if (typeof v === "object" && typeof v.value === "string") return v.value;
    return "";
  } catch {
    return "";
  }
}
async function cfgString(host, key, dflt) {
  const v = (await cfgGet(host, key)).trim();
  return v === "" ? dflt : v;
}
async function cfgFlag(host, key, dflt) {
  const v = (await cfgGet(host, key)).trim().toLowerCase();
  if (v === "") return dflt;
  return !(v === "false" || v === "0" || v === "off" || v === "no");
}
async function cfgNumber(host, key, dflt) {
  // 未设置/空串不是 0：Number("") === 0 会把「没配」当成合法值（TS 语义是回落代码默认）。
  const raw = (await cfgGet(host, key)).trim();
  if (raw === "") return dflt;
  const v = Number(raw);
  return Number.isFinite(v) ? v : dflt;
}
// hosts.ts resolveHost：自有设置 → 共享 MINIMAX_API_BASE(+sharedPath) → 区默认值表。
async function resolveHost(host, { setting, shared, sharedPath, defaults, region }) {
  const own = setting ? (await cfgGet(host, setting)).trim() : "";
  if (own) return bareHost(own);
  const sh = shared ? (await cfgGet(host, shared)).trim() : "";
  if (sh) return `${bareHost(sh)}${sharedPath ?? ""}`;
  return bareHost(defaults[regionKeyOf(region)]);
}
async function regionOf(host, explicit) {
  if (explicit) return regionKeyOf(explicit);
  return regionKeyOf(await cfgString(host, "MINIMAX_REGION", "cn"));
}

// host.http.fetch 的响应面：真宿主回 {status, headers, body}，既有插件桩回 {status, headers, bodyText}。
// 两面都认（bodyText 优先——既有四家已按此读，真宿主侧由其桩/集成层对齐，见交付报告）。
function respText(r) {
  return String(r?.bodyText ?? r?.body ?? "");
}
function respStatus(r) {
  return Number(r?.status ?? 0);
}
function respOk(r) {
  if (typeof r?.ok === "boolean") return r.ok;
  const s = respStatus(r);
  return s >= 200 && s < 300;
}
function headerGet(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") {
    const v = headers.get(name);
    return v == null ? null : String(v);
  }
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  return key ? String(headers[key]) : null;
}
function parseJson(text) {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}
// upstream/status.ts retryAfterMs 的插件面：头优先（秒数或 HTTP 日期），正文兜底简版。
// TS 原版正文兜底带分句边界与语义门（见 tokenrhythm 插件的完整平移）；本插件只用头面 +
// 数字+单位的宽松兜底，完整口径待阶段2 与宿主 retry 面对齐后收口（偏离条同 health 第9条）。
function retryAfterMsOf(headers, bodyText) {
  const raw = headerGet(headers, "retry-after");
  if (raw) {
    const t = String(raw).trim();
    if (t) {
      const sec = Number(t);
      if (Number.isFinite(sec)) return Math.max(0, Math.round(sec * 1000));
      const at = Date.parse(t);
      if (Number.isFinite(at)) return Math.max(0, at - Date.now());
    }
  }
  const m = /(\d+(?:\.\d+)?)\s*(milliseconds?|ms|seconds?|secs?|s|minutes?|mins?|m|秒钟|秒|分钟)/i.exec(String(bodyText ?? ""));
  if (!m) return null;
  const n = Number(m[1]);
  const u = m[2].toLowerCase();
  let ms = null;
  if (u.startsWith("ms") || u.startsWith("millisecond")) ms = Math.round(n);
  else if (u.startsWith("s") || u === "秒" || u === "秒钟") ms = Math.round(n * 1000);
  else if (u.startsWith("m") || u === "分钟") ms = Math.round(n * 60_000);
  return ms !== null && ms <= 60_000 ? ms : null;
}

// ---------------------------------------------------------------------------
// 会话与凭据（TS oauth/session.ts + auth.ts 的插件面；file 模式见偏离条2）
// ---------------------------------------------------------------------------
async function storeGet(host, key) {
  if (!host?.store?.get) return null;
  const v = await host.store.get(key);
  if (v == null) return null;
  if (typeof v === "string") return parseJson(v);
  return v;
}
async function storeSet(host, key, value) {
  await host.store.set(key, value);
}
async function loadSession(host, accountId) {
  const raw = await storeGet(host, sessionKey(accountId));
  return hasTokens(raw) ? raw : null;
}
async function saveSession(host, session, accountId) {
  await storeSet(host, sessionKey(accountId), session);
}
function credentialOf(host, session) {
  const now = nowOf(host);
  const remainingMs = num(session.expiresAtMs) - now;
  return {
    accessToken: String(session.accessToken ?? ""),
    generation: num(session.generation),
    expiresAtMs: num(session.expiresAtMs),
    remainingMs,
    status: remainingMs > 0 ? "authenticated" : "expired",
    region: String(session.region ?? "cn"),
    loginAtMs: num(session.loginAtMs),
  };
}
function reloginHintText() {
  return "会话被服务端拒绝。在面板上重新登录这个账号。";
}
function loginHintText(accountId) {
  return `还没有登录。用面板的设备登录给这个账号登录一次（session:provider:${accountId}）。凭据之后由定时器自动刷新。`;
}
async function requireSession(host, accountId) {
  const session = await loadSession(host, accountId);
  if (!session) throw new MinimaxError(loginHintText(accountId), "auth", 401);
  return session;
}

// vendorProbe 四态（provider-kinds.ts）。
const vendorOk = (host, value) => ({ state: "ok", value, at: nowOf(host) });
const vendorUnauthorized = (host, message) => ({ state: "unauthorized", message, at: nowOf(host) });
const vendorFailed = (host, message) => ({ state: "failed", message, at: nowOf(host) });
const vendorMissing = (host) => ({ state: "missing", at: nowOf(host) });

// ---------------------------------------------------------------------------
// 签名请求（checkin.ts buildRequest 的平移；积分/签到/开关共用）
// ---------------------------------------------------------------------------
function osNameOf() {
  const p = globalThis.process;
  if (p && typeof p.platform === "string" && p.platform) return p.platform;
  return "unknown";
}
function timezoneOffsetSeconds() {
  try {
    const v = new Date().getTimezoneOffset();
    return Number.isFinite(v) ? String(v * -60) : "0";
  } catch {
    return "0";
  }
}
// 在 origin 上拼签名请求。origin 由各表解析后传入（TS points.signedRequest 换 origin 的做法）。
async function buildSignedRequest(host, origin, path, method, token, userId, region, nowMs, payload) {
  const language = regionLanguage(region);
  const appVersion = await cfgString(host, "MINIMAX_APP_VERSION", APP_VERSION_DEFAULT);
  const osName = (await cfgString(host, "MINIMAX_OS_NAME", "")) || osNameOf();
  const query = formBody([
    ["device_platform", "web"],
    ["biz_id", "3"],
    ["app_id", "3001"],
    ["version_code", "22201"],
    ["is_desktop", "1"],
    ["desktop_version", appVersion],
    ["unix", String(nowMs)],
    ["timezone_offset", timezoneOffsetSeconds()],
    ["sys_language", language],
    ["lang", language],
    ["device_id", "0"],
    ["os_name", osName],
    ["browser_name", "mcode"],
    ["user_id", userId || "0"],
    ["client", "mcode"],
  ]);
  const url = `${bareHost(origin)}${path}?${query}`;
  const body = payload ?? (method === "POST" ? "{}" : undefined);
  const signatureBody = body ?? "";
  const yyBody = body ?? "{}";
  const second = Math.floor(nowMs / 1000);
  const pathWithSearch = `${path}?${query}`;
  return {
    url,
    body,
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": "MiniMaxCode",
      Authorization: `Bearer ${token}`,
      yy: await md5Of(host, `${encodeURIComponent(pathWithSearch)}_${yyBody}${await md5Of(host, String(nowMs))}${YY_SUFFIX}`),
      "x-timestamp": String(second),
      "x-signature": await md5Of(host, `${second}${SIGNATURE_SALT}${signatureBody}`),
    },
  };
}
async function signedFetchJson(host, req) {
  // points.ts ask()：失败/非 2xx/非 JSON 一律 null（调用方按「不知道」处理，不抛）。
  let r;
  try {
    r = await host.http.fetch(req.url, { method: req.method ?? "GET", headers: req.headers, body: req.body });
  } catch (e) {
    host.log?.warn?.(`[minimax] ${req.path ?? ""} 没答上来：${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
  if (!respOk(r)) {
    host.log?.warn?.(`[minimax] ${req.path ?? ""} 答 HTTP ${respStatus(r)}`);
    return null;
  }
  return parseJson(respText(r));
}
function amountOf(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  const v = Number(String(raw).replace(/,/g, "").trim());
  return Number.isFinite(v) ? v : null;
}
// points.ts isLotExpired / pointsFromLedger（同一把尺子，面板与路由判定不许两样）。
function isLotExpired(expireAtMs, now) {
  return expireAtMs > 0 && expireAtMs <= now;
}
function pointsFromLedger(lots, now) {
  if (lots === null) return null;
  let total = 0;
  for (const lot of lots) {
    if (isLotExpired(lot.expireAtMs, now)) continue;
    total += lot.remaining;
  }
  return total;
}

let workspaceCache = null; // {token, at, value:{id, groupId}}（points.ts 同形状，模块内缓存）
async function selectedWorkspace(host, token, region, nowMs) {
  const cached = workspaceCache;
  if (cached && cached.token === token && nowMs - cached.at < WORKSPACE_TTL_MS) return cached.value;
  const origin = await resolveHost(host, { setting: "MINIMAX_AGENT_BASE", shared: "MINIMAX_API_BASE", defaults: AGENT_HOSTS, region });
  const req = await buildSignedRequest(host, origin, USER_EXTRA_PATH, "POST", token, "", region, nowMs);
  req.method = "POST";
  req.path = USER_EXTRA_PATH;
  const body = await signedFetchJson(host, req);
  const rows = Array.isArray(body?.data?.workspaces) ? body.data.workspaces : Array.isArray(body?.workspaces) ? body.workspaces : [];
  const chosen = rows.find((row) => row?.selected) ?? rows[0];
  const id = chosen?.workspace_id === null || chosen?.workspace_id === undefined ? "" : String(chosen.workspace_id);
  if (id === "") {
    host.log?.warn?.("[minimax] 拿不到 workspace_id（get_user_extra_info 里没有 workspaces）");
    return null;
  }
  const value = { id, groupId: String(chosen.op_group_id ?? "") };
  workspaceCache = { token, at: nowMs, value };
  return value;
}
// 积分明细（points.ts fetchMiniMaxLedger）：无分页参数（客户端原样），读不到是 null 不是 0。
async function fetchLedger(host, token, region, nowMs) {
  const origin = await resolveHost(host, { setting: "MINIMAX_AGENT_BASE", shared: "MINIMAX_API_BASE", defaults: AGENT_HOSTS, region });
  const req = await buildSignedRequest(host, origin, CREDIT_DETAILS_PATH, "GET", token, "", region, nowMs);
  req.method = "GET";
  req.path = CREDIT_DETAILS_PATH;
  const body = await signedFetchJson(host, req);
  if (!body) return null;
  if (!Array.isArray(body.details)) {
    host.log?.warn?.("[minimax] 积分明细答复里没有 details 数组，当作不知道");
    return null;
  }
  return body.details.map((row) => ({
    granted: amountOf(row?.granted_amount) ?? 0,
    remaining: amountOf(row?.remaining_amount) ?? 0,
    consumed: amountOf(row?.consumed_amount) ?? 0,
    grantedAtMs: Number(row?.granted_at_ms ?? 0),
    expireAtMs: Number(row?.expire_at_ms ?? 0),
    creditType: Number(row?.credit_type ?? 0),
  }));
}
// 积分自动消耗开关（points.ts fetchMiniMaxCreditFallback）：读不到是 null（不知道），不是关。
async function fetchCreditFallback(host, token, region, nowMs) {
  try {
    const workspace = await selectedWorkspace(host, token, region, nowMs);
    const headers = {
      Accept: "application/json",
      "User-Agent": "MiniMaxCode",
      Authorization: `Bearer ${token}`,
    };
    if (workspace?.groupId) headers["X-Group-Id"] = workspace.groupId;
    const origin = await resolveHost(host, { setting: "MINIMAX_WEB_BASE", shared: "MINIMAX_API_BASE", defaults: WEB_HOSTS, region });
    const body = await signedFetchJson(host, { url: `${origin}${FALLBACK_PATH}`, method: "GET", headers, path: FALLBACK_PATH });
    if (!body) return null;
    const code = body?.base_resp?.status_code;
    if (code !== undefined && Number(code) !== 0) {
      host.log?.warn?.(`[minimax] 积分自动消耗开关答了业务码 ${code}`);
      return null;
    }
    const enabled = body.token_plan_credit_fallback_enabled;
    if (typeof enabled !== "boolean") {
      host.log?.warn?.("[minimax] 积分自动消耗开关答复里没有布尔值，当作不知道");
      return null;
    }
    return enabled;
  } catch (e) {
    host.log?.warn?.(`[minimax] 读积分自动消耗开关失败：${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

// ---------------------------------------------------------------------------
// 余额与套餐（credits.ts 的平移；平台信封 base_resp.status_code，0 为成功）
// ---------------------------------------------------------------------------
async function apiHostOf(host, region) {
  return resolveHost(host, { shared: "MINIMAX_API_BASE", defaults: MINIMAX_API_HOSTS, region });
}
function businessClassification(host, status, body) {
  // 返回 probe 或 null（null = 成功，继续取数）。401/403 与鉴权业务码 → unauthorized。
  if (status === 401 || status === 403) return vendorUnauthorized(host, `上游拒绝了这把令牌（HTTP ${status}）`);
  if (!respOk({ status })) return vendorFailed(host, `上游答了 HTTP ${status}`);
  if (!body) return vendorFailed(host, "上游的答复不是 JSON");
  const code = Number(body?.base_resp?.status_code ?? 0);
  if (code !== 0) {
    if (AUTH_FAILURE_CODES.has(code)) return vendorUnauthorized(host, `上游拒绝了这把令牌（业务码 ${code}）`);
    return vendorFailed(host, `上游报了业务错误 ${code}`);
  }
  return null;
}
const pctOf = (raw) => {
  const v = Number(String(raw ?? "").replace("%", "").trim());
  return Number.isFinite(v) ? v : 0;
};
const isoOf = (ms) => (typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : null);
async function fetchBalance(host, token, region) {
  if (!token) return vendorMissing(host);
  try {
    const origin = await apiHostOf(host, region);
    const r = await host.http.fetch(`${origin}${BALANCE_PATH}`, {
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    });
    const body = parseJson(respText(r));
    const bad = businessClassification(host, respStatus(r), body);
    if (bad) return bad;
    return vendorOk(host, {
      available: num(body.available_amount),
      cash: num(body.cash_balance),
      voucher: num(body.voucher_balance),
      credit: num(body.credit_balance),
      owed: num(body.owed_amount),
    });
  } catch (e) {
    return vendorFailed(host, `问不到余额：${e instanceof Error ? e.message : String(e)}`);
  }
}
async function fetchTokenPlan(host, token, region) {
  if (!token) return vendorMissing(host);
  try {
    const origin = await apiHostOf(host, region);
    const r = await host.http.fetch(`${origin}${TOKEN_PLAN_PATH}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    });
    const body = parseJson(respText(r));
    const bad = businessClassification(host, respStatus(r), body);
    if (bad) return bad;
    const rows = Array.isArray(body.model_remains) ? body.model_remains : [];
    return vendorOk(host, {
      windows: rows.map((row) => ({
        model: String(row?.model_name ?? ""),
        // 平台报的是「已用百分比」面：剩下 = 总量 − 已用（credits.ts 原样）。
        intervalPercent: pctOf(row?.current_interval_total_percent) - pctOf(row?.current_interval_used_percent),
        weeklyPercent: pctOf(row?.current_weekly_total_percent) - pctOf(row?.current_weekly_used_percent),
        intervalEndsAt: isoOf(row?.end_time),
        weeklyEndsAt: isoOf(row?.weekly_end_time),
        intervalRemainsMs: num(row?.remains_time),
        weeklyRemainsMs: num(row?.weekly_remains_time),
      })),
    });
  } catch (e) {
    return vendorFailed(host, `问不到套餐额度：${e instanceof Error ? e.message : String(e)}`);
  }
}

// quotaProbe 钩子（TS kind.ts minimaxQuotas/outOfCredits/recoverAt 的平移，统一形状 §3.1）。
// health 退役：老 health 导出删除，额度面走 quotaProbe。
function makeProbe(state, message, extra = {}) {
  return {
    state,
    views: extra.views ?? [],
    recoverAt: extra.recoverAt ?? null,
    message,
  };
}

const isoMs = (v) => (typeof v === "number" && Number.isFinite(v) ? v : v ? Date.parse(String(v)) : 0);

function minimaxBalanceView(balanceValue, ledger, region) {
  const lots = (ledger ?? [])
    .filter((lot) => !isLotExpired(lot.expireAtMs, Date.now()))
    .map((lot, index) => ({
      id: `minimax-credit-${index}`,
      sourceLabel: Number(lot.creditType) === 2 ? "签到积分" : "账户积分",
      remaining: num(lot.remaining),
      expiresAt: num(lot.expireAtMs),
      status: num(lot.remaining) > 0 ? "有效" : "已用完",
    }));
  const nextExpiryAt = lots
    .map((lot) => lot.expiresAt)
    .filter((at) => at > 0)
    .sort((a, b) => a - b)[0] ?? 0;
  const expiring = lots
    .filter((lot) => lot.expiresAt > 0)
    .reduce((sum, lot) => sum + lot.remaining, 0);
  return {
    available: num(balanceValue?.available),
    total: num(balanceValue?.available),
    used: 0,
    unit: regionKeyOf(region) === "en" ? "USD" : "CNY",
    lots,
    nextExpiryAt,
    expiring,
    note: "MiniMax 钱包余额 + 签到积分",
  };
}

function minimaxTokenPlanView(planValue) {
  const rows = Array.isArray(planValue?.windows) ? planValue.windows : [];
  return rows
    .filter((row) => String(row?.model ?? "").trim().toLowerCase() !== "video")
    .flatMap((row) => [
      {
        label: String(row?.model ?? ""),
        kind: "interval",
        remainingPercent: Math.round(num(row?.intervalPercent)),
        resetsAt: isoMs(row?.intervalEndsAt),
      },
      {
        label: String(row?.model ?? ""),
        kind: "weekly",
        remainingPercent: Math.round(num(row?.weeklyPercent)),
        resetsAt: isoMs(row?.weeklyEndsAt),
      },
    ]);
}
// health 钩子（TS health.ts minimaxHealth.refresh 的平移：余额、套餐额度、
// 判定值、积分明细、自动消耗开关）。
export async function health(accountRef) {
  const host = currentHost();
  const accountId = String(accountRef?.accountId ?? accountRef?.id ?? "minimax");
  const nowMs = host ? nowOf(host) : Date.now();
  const missingCell = () => ({
    balance: null,
    tokenPlan: null,
    balanceProbe: vendorMissing(host ?? { now: () => nowMs }),
    tokenPlanProbe: vendorMissing(host ?? { now: () => nowMs }),
    credits: null,
    points: { amount: null, at: nowMs },
    creditFallbackEnabled: { enabled: null, at: nowMs },
  });
  if (!host) return missingCell();
  try {
    const session = await loadSession(host, accountId);
    if (!session) return missingCell();
    const cred = credentialOf(host, session);
    const region = await regionOf(host, cred.region);
    const ledger = await fetchLedger(host, cred.accessToken, region, nowOf(host));
    const balance = await fetchBalance(host, cred.accessToken, region);
    const tokenPlan = await fetchTokenPlan(host, cred.accessToken, region);
    return {
      balance: balance.state === "ok" ? balance.value : null,
      tokenPlan: tokenPlan.state === "ok" ? tokenPlan.value : null,
      balanceProbe: balance,
      tokenPlanProbe: tokenPlan,
      credits: ledger,
      points: { amount: pointsFromLedger(ledger, nowOf(host)), at: nowOf(host) },
      creditFallbackEnabled: { enabled: await fetchCreditFallback(host, cred.accessToken, region, nowOf(host)), at: nowOf(host) },
    };
  } catch (e) {
    try {
      host.log?.warn?.(`[minimax] health ${accountId}: ${e instanceof Error ? e.message : String(e)}`);
    } catch {}
    return missingCell();
  }
}


export async function quotaProbe(accountRef) {
  const host = currentHost();
  const accountId = String(accountRef?.accountId ?? accountRef?.id ?? "minimax");
  const nowMs = host ? nowOf(host) : Date.now();
  if (!host) return makeProbe("unknown", "宿主未绑定 host，无法查询 MiniMax 额度");
  try {
    const session = await loadSession(host, accountId);
    if (!session) return makeProbe("missing", "还没有登录 MiniMax，无法查询额度");
    const cred = credentialOf(host, session);
    const region = await regionOf(host, cred.region);
    const ledger = await fetchLedger(host, cred.accessToken, region, nowOf(host));
    const balance = await fetchBalance(host, cred.accessToken, region);
    const tokenPlan = await fetchTokenPlan(host, cred.accessToken, region);

    // 探针结论归状态：任一 unauthorized → unauthorized；任一 failed → unknown。
    if (balance.state === "unauthorized" || tokenPlan.state === "unauthorized") {
      const msg = balance.state === "unauthorized" ? balance.message : tokenPlan.message;
      return makeProbe("unauthorized", msg);
    }
    if (balance.state === "failed" || tokenPlan.state === "failed") {
      const msg = balance.state === "failed" ? balance.message : tokenPlan.message;
      return makeProbe("unknown", `未能查询 MiniMax 额度：${msg}`);
    }

    const planWindows = tokenPlan.state === "ok" ? minimaxTokenPlanView(tokenPlan.value) : [];
    const balanceValue = balance.state === "ok" ? balance.value : null;
    const points = pointsFromLedger(ledger, nowOf(host));
    const fallback = await fetchCreditFallback(host, cred.accessToken, region, nowOf(host));

    // plan 见底判定（照 TS outOfCredits）：每个文本模型至少一窗见底，且（积分不足或开关关）→ no_quota。
    // 逐模型两窗都见底才算 plan 见底（与 TS every(interval<=0 || weekly<=0) 同口径）。
    const models = [];
    for (let i = 0; i < planWindows.length; i += 2) {
      const interval = planWindows[i];
      const weekly = planWindows[i + 1];
      if (interval && weekly) models.push(interval.remainingPercent <= 0 || weekly.remainingPercent <= 0);
    }
    const allSpent = models.length > 0 && models.every(Boolean);
    const hasCredit = typeof points === "number" && points > 0 && fallback === true;
    if (allSpent && !hasCredit) {
      const views = [];
      if (balanceValue) views.push({ balance: minimaxBalanceView(balanceValue, ledger, region) });
      if (planWindows.length) views[0] = { ...(views[0] ?? {}), tokenPlan: { windows: planWindows } };
      return makeProbe("no_quota", "MiniMax 套餐额度已用尽（积分不足或自动消耗开关关闭）", { views });
    }

    const views = [];
    if (balanceValue) views.push({ balance: minimaxBalanceView(balanceValue, ledger, region) });
    if (planWindows.length) views.push({ tokenPlan: { windows: planWindows } });
    return makeProbe("ok", "MiniMax 额度已取到", { views });
  } catch (e) {
    try {
      host.log?.warn?.(`[minimax] quotaProbe ${accountId}: ${e instanceof Error ? e.message : String(e)}`);
    } catch {}
    return makeProbe("unknown", `查询 MiniMax 额度时抛出异常：${e instanceof Error ? e.message : String(e)}`);
  }
}

// credential 钩子（TS credential.ts 的平移：会话由定时器刷新，手动只报状态不换令牌）。
export const credential = {
  async test(accountRef) {
    const host = currentHost();
    if (!host) throw new MinimaxError("宿主未绑定 host，无法读取会话", "config", 500);
    const accountId = String(accountRef?.accountId ?? accountRef?.id ?? "minimax");
    const session = await requireSession(host, accountId);
    const cred = credentialOf(host, session);
    return { ok: true, message: `可用，第 ${cred.generation} 代，剩余 ${Math.round(cred.remainingMs / 60000)} 分钟` };
  },
  async refresh(accountRef) {
    const host = currentHost();
    if (!host) throw new MinimaxError("宿主未绑定 host，无法读取会话", "config", 500);
    const accountId = String(accountRef?.accountId ?? accountRef?.id ?? "minimax");
    const session = await loadSession(host, accountId);
    if (!session) return { ok: false, message: "这份会话已失效，需要重新登录（在面板上登录一次）", generation: 0 };
    const cred = credentialOf(host, session);
    if (cred.status !== "authenticated") {
      return { ok: false, message: "这份会话已失效，需要重新登录（在面板上登录一次）", generation: cred.generation };
    }
    return {
      ok: true,
      message: `会话由服务定时刷新（第 ${cred.generation} 代，剩余 ${Math.round(cred.remainingMs / 60000)} 分钟）`,
      generation: cred.generation,
    };
  },
};

// ---------------------------------------------------------------------------
// Anthropic 帧 → ir 事件译法（forwardStream 与 forward 共用；与 go dialect 流式译法对齐）
// ---------------------------------------------------------------------------
function decodeAnthropicUsage(u) {
  const o = isPlainObject(u) ? u : {};
  const usage = {
    Input: num(o.input_tokens),
    Output: num(o.output_tokens),
    CacheRead: num(o.cache_read_input_tokens),
    CacheWrite: num(o.cache_creation_input_tokens),
  };
  if (isPlainObject(o.cache_creation)) {
    usage.CacheWrite1h = num(o.cache_creation.ephemeral_1h_input_tokens);
    if (usage.CacheWrite === 0) {
      usage.CacheWrite = num(o.cache_creation.ephemeral_5m_input_tokens) + usage.CacheWrite1h;
    }
  }
  return usage;
}
function mergeAnthropicUsage(base, next) {
  const prev = isPlainObject(base) ? base : {};
  const merged = {};
  for (const key of new Set([...Object.keys(prev), ...Object.keys(next)])) {
    merged[key] = Math.max(num(prev[key]), num(next[key]));
  }
  return merged;
}
// anthropicStopOf（go dialect 同款）：verbatim 保留进 AnthropicStop，Stop 落归一四格。
function anthropicStopOf(verbatim, hasToolUse) {
  switch (verbatim) {
    case "end_turn": return "stop";
    case "max_tokens": return "length";
    case "tool_use": return "tool";
    case "stop_sequence": return "stop";
    case "refusal": return "filter";
    case "": return hasToolUse ? "tool" : "stop";
    default: return "stop";
  }
}
function responsesErrorText(err) {
  if (typeof err === "string") return err;
  if (isPlainObject(err)) return String(err.message ?? err.error ?? JSON.stringify(err));
  return err == null ? "" : String(err);
}
function responsesErrorCode(err) {
  if (isPlainObject(err)) return String(err.code ?? err.type ?? "");
  return "";
}
function newStreamState() {
  return { blocks: new Map(), usageSent: false, usage: null };
}
// 译一帧上游文本为 0..n 个 ir 事件，经 emit(evJson) 逐个回宿主。帧形态见交付报告对照表。
function translateFrame(host, state, frameText, emit) {
  const payload = String(frameText ?? "").trim();
  if (!payload || payload === "[DONE]") return;
  const m = parseJson(payload);
  if (!isPlainObject(m)) {
    host?.log?.warn?.(`[minimax] 上游帧不是 JSON 对象，跳过：${payload.slice(0, 80)}`);
    return;
  }
  const typ = strField(m, "type");
  switch (typ) {
    case "message_start": {
      const msg = isPlainObject(m.message) ? m.message : {};
      emit({ Kind: K.Start, MsgID: strField(msg, "id"), Model: strField(msg, "model") });
      if (isPlainObject(msg.usage)) state.usage = decodeAnthropicUsage(msg.usage);
      break;
    }
    case "content_block_start": {
      const idx = num(m.index);
      const cb = isPlainObject(m.content_block) ? m.content_block : {};
      const bt = strField(cb, "type");
      const block = { type: bt, id: strField(cb, "id"), name: strField(cb, "name"), searchQuery: "" };
      state.blocks.set(idx, block);
      if (bt === "thinking") {
        emit({ Kind: K.ThinkStart, ID: block.id });
        if (strField(cb, "thinking")) emit({ Kind: K.Think, Text: strField(cb, "thinking") });
      } else if (bt === "redacted_thinking") {
        emit({ Kind: K.Sealed, Text: JSON.stringify(cb), Name: "anthropic" });
      } else if (bt === "text") {
        if (strField(cb, "text")) emit({ Kind: K.Text, Text: strField(cb, "text") });
      } else if (bt === "tool_use") {
        if (block.name === "web_search") {
          block.type = "server_tool_use"; // 服务端工具：等 input_json_delta 集齐再出 KSearch
        } else {
          emit({ Kind: K.ToolStart, ID: block.id, Name: block.name });
          if (cb.input !== undefined && cb.input !== null && !(isPlainObject(cb.input) && Object.keys(cb.input).length === 0)) {
            emit({ Kind: K.ToolArgs, ID: block.id, Name: block.name, Text: JSON.stringify(cb.input) });
          }
        }
      }
      break;
    }
    case "content_block_delta": {
      const idx = num(m.index);
      const delta = isPlainObject(m.delta) ? m.delta : {};
      const dt = strField(delta, "type");
      const block = state.blocks.get(idx);
      if (dt === "text_delta") {
        emit({ Kind: K.Text, Text: strField(delta, "text") });
      } else if (dt === "thinking_delta") {
        emit({ Kind: K.Think, Text: strField(delta, "thinking") });
      } else if (dt === "signature_delta") {
        emit({ Kind: K.Sig, Text: strField(delta, "signature"), Name: "anthropic" });
      } else if (dt === "input_json_delta") {
        const frag = strField(delta, "partial_json");
        if (block?.type === "server_tool_use") {
          block.searchQuery += frag;
        } else {
          emit({ Kind: K.ToolArgs, ID: block?.id ?? "", Name: block?.name ?? "", Text: frag });
        }
      }
      break;
    }
    case "content_block_stop": {
      const idx = num(m.index);
      const block = state.blocks.get(idx);
      if (block?.type === "server_tool_use") {
        const parsed = parseJson(block.searchQuery);
        const q = isPlainObject(parsed) ? strField(parsed, "query") : "";
        emit({ Kind: K.Search, ID: block.id, Text: q });
      }
      break;
    }
    case "message_delta": {
      const delta = isPlainObject(m.delta) ? m.delta : {};
      const verbatim = strField(delta, "stop_reason");
      const hasToolUse = [...state.blocks.values()].some((b) => b.type === "tool_use");
      emit({ Kind: K.Stop, Stop: anthropicStopOf(verbatim, hasToolUse), AnthropicStop: verbatim });
      if (isPlainObject(m.usage) && !state.usageSent) {
        emit({ Kind: K.Usage, Usage: mergeAnthropicUsage(state.usage, decodeAnthropicUsage(m.usage)) });
        state.usageSent = true;
      }
      break;
    }
    case "message_stop":
      if (!state.usageSent && state.usage) {
        emit({ Kind: K.Usage, Usage: state.usage });
        state.usageSent = true;
      }
      break;
    case "ping":
      break; // 上游心跳：静默（KAlive 由宿主管道产，见偏离条13）
    case "error": {
      emit({ Kind: K.Error, Text: responsesErrorText(m.error), Code: responsesErrorCode(m.error) });
      break;
    }
    default:
      break; // 未知帧型：静默跳过（译法与 go dialect 一致，不编造事件）
  }
}
// 非流式整包（Anthropic message JSON）→ 事件序列（forward 缓冲路径用）。
function translateJsonMessage(host, state, message, emit) {
  if (!isPlainObject(message)) {
    emit({ Kind: K.Error, Text: "上游答复不是 JSON 对象", Code: "api_error" });
    return;
  }
  if (strField(message, "id") || strField(message, "model")) {
    emit({ Kind: K.Start, MsgID: strField(message, "id"), Model: strField(message, "model") });
  }
  const content = Array.isArray(message.content) ? message.content : [];
  content.forEach((b, i) => {
    if (!isPlainObject(b)) return;
    const bt = strField(b, "type");
    const id = strField(b, "id");
    const name = strField(b, "name");
    state.blocks.set(i, { type: bt, id, name, searchQuery: "" });
    if (bt === "text") {
      if (strField(b, "text")) emit({ Kind: K.Text, Text: strField(b, "text") });
    } else if (bt === "thinking") {
      emit({ Kind: K.ThinkStart, ID: id });
      if (strField(b, "thinking")) emit({ Kind: K.Think, Text: strField(b, "thinking") });
    } else if (bt === "redacted_thinking") {
      emit({ Kind: K.Sealed, Text: JSON.stringify(b), Name: "anthropic" });
    } else if (bt === "tool_use") {
      emit({ Kind: K.ToolStart, ID: id, Name: name });
      if (b.input !== undefined && b.input !== null) {
        emit({ Kind: K.ToolArgs, ID: id, Name: name, Text: JSON.stringify(b.input) });
      }
    }
  });
  const verbatim = strField(message, "stop_reason");
  const hasToolUse = [...state.blocks.values()].some((b) => b.type === "tool_use");
  emit({ Kind: K.Stop, Stop: anthropicStopOf(verbatim, hasToolUse), AnthropicStop: verbatim });
  if (isPlainObject(message.usage)) {
    emit({ Kind: K.Usage, Usage: decodeAnthropicUsage(message.usage) });
    state.usageSent = true;
  }
}

// forwardStream(req, frame, emit)：宿主逐帧喂同一 req（strm.go：同 req 值每帧复用引用）。
// 译法状态按 req 对象身份存（WeakMap）；req 不是对象时用模块单例回退（单流串行调用下等价）。
const streamStates = new WeakMap();
let fallbackStreamState = null;
export function forwardStream(req, frame, emit) {
  const host = currentHost();
  const emitFn = typeof emit === "function" ? emit : host?.stream?.emit;
  if (typeof emitFn !== "function") throw new MinimaxError("forwardStream 缺 emit 面", "config", 500);
  let state;
  if (req && typeof req === "object") {
    state = streamStates.get(req);
    if (!state) {
      state = newStreamState();
      streamStates.set(req, state);
    }
  } else {
    if (!fallbackStreamState) fallbackStreamState = newStreamState();
    state = fallbackStreamState;
  }
  translateFrame(host, state, frame, emitFn);
}
// 测试/单帧调用辅助：以全新状态译一帧（宿主桩与离线对照用，不在热路径）。
export function __translateFrame(frameText, emit) {
  translateFrame(currentHost(), newStreamState(), frameText, emit);
}

// ---------------------------------------------------------------------------
// 上游请求组装（deliver.ts + transport.ts 的平移）
// ---------------------------------------------------------------------------
// deliver.ts minimaxMaxOutput：上限只来自目录，查不到就拒（不编数）。
function minimaxMaxOutput(model) {
  const found = MINIMAX_MODELS.find((m) => m.id === model);
  if (!found) throw new MinimaxError(`没有这个 MiniMax 模型：${model}`, "invalid_request_error", 400);
  return found.output;
}
// transport.ts classify：HTTP 状态/业务码 → Anthropic 式错误类型。
function classifyError(status, code) {
  if (status === 401) return "authentication_error";
  if (status === 403) return "permission_error";
  if (status === 404) return "not_found_error";
  if (status === 400) return "invalid_request_error";
  if (status === 429) return "rate_limit_error";
  if (code === 50110 || code === 2056) return "usage_limit_error"; // credits / plan exhausted
  if (status >= 500) return "api_error";
  return "api_error";
}
// transport.ts gatewayErrorMessage：从上游正文里挑它自己的那句话。
function gatewayErrorMessage(status, body, text) {
  const code = body?.base_resp?.status_code;
  const message =
    body?.error?.message || body?.error || body?.base_resp?.status_msg || (typeof body?.message === "string" ? body.message : "") || text || "upstream error";
  return { type: classifyError(status, typeof code === "number" ? code : undefined), message: String(message) };
}
// deliver.ts minimaxRejection / trailingCode：业务码先看信封，再看正文末尾括号。
function trailingCodeOf(text) {
  const found = /\((\d{3,6})\)\s*$/.exec(String(text ?? "").trim());
  return found ? Number(found[1]) : null;
}
function rejectionOf(status, headers, text) {
  const parsedRaw = parseJson(text);
  const parsed = isPlainObject(parsedRaw) ? parsedRaw : null;
  const { type, message } = gatewayErrorMessage(status, parsed, text);
  const code = parsed?.base_resp?.status_code ?? trailingCodeOf(message);
  const retry = retryAfterMsOf(headers, text);
  return {
    status,
    type,
    // 截断口径同 TS scrubForClient(message, 4000) 的长度面；内容抹洗见偏离条11。
    message: String(message).slice(0, 4000),
    businessCode: typeof code === "number" && Number.isFinite(code) ? code : null,
    retryAfterMs: retry,
    bodyText: String(text ?? ""),
  };
}
function accountIdOfReq(req) {
  return String(
    req?.accountId ?? req?.account?.id ?? req?.accountRef?.id ?? req?.accountRef?.accountId ?? "minimax"
  );
}
// 组 Anthropic 目标面请求体（deliver 重写三格：model/stream/max_tokens，余字段透传）。
function buildAnthropicBody(req) {
  const model = String(req?.upstreamModel ?? req?.model ?? "");
  let body;
  if (isPlainObject(req?.body)) {
    body = { ...req.body };
  } else {
    body = {};
    const pass = ["messages", "system", "tools", "tool_choice", "temperature", "top_p", "top_k", "stop_sequences", "metadata", "thinking", "service_tier"];
    for (const key of pass) {
      if (req[key] !== undefined) body[key] = req[key];
    }
    if (body.messages === undefined) {
      const items = req?.inputItems ?? req?.items ?? req?.input ?? [];
      body.messages = items;
    }
    if (req?.max_tokens !== undefined) body.max_tokens = req.max_tokens;
    else if (req?.maxTokens !== undefined) body.max_tokens = req.maxTokens;
    else if (req?.max_output_tokens !== undefined) body.max_tokens = req.max_output_tokens;
  }
  body.model = model;
  body.stream = Boolean(req?.stream);
  let upstreamMaxTokens = null;
  if (typeof body.max_tokens === "number") {
    upstreamMaxTokens = body.max_tokens;
  } else if (req?.dialect !== "anthropic") {
    // deliver.ts：客户端方言非 anthropic（枢轴要补默认上限）时查目录；anthropic 直通不查、
    // 不为用不上的默认值提前拒未知模型。
    upstreamMaxTokens = minimaxMaxOutput(model);
    body.max_tokens = upstreamMaxTokens;
  }
  return { body, upstreamMaxTokens };
}
async function upstreamUrlOf(host, region) {
  const base = await resolveHost(host, {
    setting: "MINIMAX_BASE_URL",
    shared: "MINIMAX_API_BASE",
    sharedPath: INFER_PATH,
    defaults: INFER_HOSTS,
    region,
  });
  return `${base}/messages`;
}
function pathOfUrl(url) {
  try {
    return new URL(url).pathname;
  } catch {
    return INFER_PATH + "/messages";
  }
}
// transport.ts upstreamHeaders：指纹面原样（归因三头可经 MINIMAX_ATTRIBUTION_HEADERS 关）。
async function upstreamHeaders(host, token, bodyText, upstreamUrl, nowMs) {
  const ua = await cfgString(host, "MINIMAX_USER_AGENT", "MiniMaxCode");
  const version = await cfgString(host, "MINIMAX_ANTHROPIC_VERSION", "2023-06-01");
  const headers = {
    Accept: "application/json",
    "Content-Type": "application/json",
    "User-Agent": ua,
    Authorization: `Bearer ${token}`,
    "anthropic-version": version,
  };
  const attribution = await cfgFlag(host, "MINIMAX_ATTRIBUTION_HEADERS", true);
  if (attribution) {
    const second = Math.floor(nowMs / 1000);
    const upPath = pathOfUrl(upstreamUrl);
    headers.yy = await md5Of(host, `${encodeURIComponent(upPath)}_${bodyText}${await md5Of(host, String(nowMs))}${YY_SUFFIX}`);
    headers["x-timestamp"] = String(second);
    headers["x-signature"] = await md5Of(host, `${second}${SIGNATURE_SALT}${bodyText}`);
  }
  return headers;
}

// forward(req, emit)：整请求级交付（纯数据面）。
// req: {model, upstreamModel?, dialect?, stream, messages/inputItems, tools?, ...,
//       accountId/accountRef, region?, body?（已是 anthropic 目标面时透传基底）}
// 行为：组体 → 读会话令牌 → 发上游 → 译响应事件经 emit；401 抛错（同 TS minimaxChat：
// 请求路径不换令牌，把话说清楚）；其余平台拒绝不抛、译成 KError 事件并在返回值里留痕
// （宿主的降级/冷却结算面，见偏离条10）。返回 {status, upstreamMaxTokens, upstreamError?}。
export async function forward(req, emit) {
  const host = currentHost();
  if (!host?.http?.fetch) throw new MinimaxError("宿主未提供 host.http.fetch，无法转发", "config", 500);
  const emitFn = typeof emit === "function" ? emit : null;
  const accountId = accountIdOfReq(req);
  const session = await loadSession(host, accountId);
  if (!session) throw new MinimaxError(loginHintText(accountId), "auth", 401);
  const cred = credentialOf(host, session);
  const region = await regionOf(host, req?.region ?? cred.region);
  const { body, upstreamMaxTokens } = buildAnthropicBody(req);
  const bodyText = JSON.stringify(body);
  const url = await upstreamUrlOf(host, region);
  const headers = await upstreamHeaders(host, cred.accessToken, bodyText, url, nowOf(host));
  const res = await host.http.fetch(url, { method: "POST", headers, body: bodyText });
  const status = respStatus(res);
  const text = respText(res);
  // TS minimaxChat：401 是「发出去的令牌不是服务端认的那把」，原样抛错带代次（定时器换令牌，请求路径不换）。
  if (status === 401) {
    throw new MinimaxError(`access token rejected (generation ${cred.generation})`, reloginHintText(), 401);
  }
  if (!respOk(res)) {
    const rejection = rejectionOf(status, res?.headers, text);
    if (emitFn) {
      emitFn({
        Kind: K.Error,
        Text: rejection.message,
        Code: rejection.businessCode !== null ? String(rejection.businessCode) : rejection.type,
        Status: rejection.status,
      });
    }
    return { status, upstreamMaxTokens, upstreamError: rejection };
  }
  if (emitFn) {
    const state = newStreamState();
    if (body.stream) {
      // 缓冲响应里的 SSE 文本按帧拆开走同一译法（宿主已剥前缀时帧是裸 JSON 行；带 data: 前缀的在此剥）。
      for (const line of text.split(/\r?\n/)) {
        const frame = line.startsWith("data:") ? line.slice(5).replace(/^ /, "") : line;
        translateFrame(host, state, frame, emitFn);
      }
    } else {
      translateJsonMessage(host, state, parseJson(text), emitFn);
    }
  }
  return { status, upstreamMaxTokens };
}

// ---------------------------------------------------------------------------
// 模型目录（models.ts minimaxCatalogModels 的平移，§3 models 面）
// ---------------------------------------------------------------------------
export function models(accountRef) {
  void accountRef; // 目录归代码、不因账号而异（TS kind.models 恒回同一份静态表）
  return MINIMAX_MODELS.map((m) => ({
    id: m.id,
    displayName: m.display_name,
    reasoning: m.reasoning,
    toolCall: m.tool_call,
    contextWindow: m.context,
    maxOutputTokens: m.output,
    effortOptions: [...m.effortOptions],
  }));
}

// ---------------------------------------------------------------------------
// 设备登录（oauth/device.ts + shared.ts + login.ts 的平移）
// ---------------------------------------------------------------------------
async function oauthOriginOf(host, region) {
  return resolveHost(host, { setting: "MINIMAX_OAUTH_ORIGIN", defaults: OAUTH_ORIGINS, region });
}
async function clientIdOf(host) {
  return cfgString(host, "MINIMAX_CLIENT_ID", DEFAULT_CLIENT_ID);
}
async function audienceOf(host) {
  return cfgString(host, "MINIMAX_AUDIENCE", DEFAULT_AUDIENCE);
}
async function scopesOf(host) {
  const raw = await cfgString(host, "MINIMAX_SCOPES", DEFAULT_SCOPES.join(" "));
  const list = raw.split(/\s+/).filter(Boolean);
  return list.length ? list : [...DEFAULT_SCOPES];
}
async function postForm(host, endpoint, values) {
  const r = await host.http.fetch(endpoint, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body: formBody(Object.entries(values)),
  });
  const body = parseJson(respText(r)) ?? {};
  const error = typeof body?.error === "string" ? body.error : undefined;
  return { ok: respOk(r) && !error, status: respStatus(r), body: isPlainObject(body) ? body : {}, error };
}
function jwtClaims(token) {
  const parts = String(token).split(".");
  if (parts.length !== 3 || !parts[1]) return undefined;
  const host = currentHost();
  try {
    if (typeof host?.crypto?.base64UrlDecode === "function") {
      const v = host.crypto.base64UrlDecode(parts[1]);
      return JSON.parse(String(v && typeof v.then === "function" ? parts[1] : v));
    }
  } catch {}
  try {
    return JSON.parse(base64UrlDecodePure(parts[1]));
  } catch {
    return undefined;
  }
}
// shared.ts parseGrant：同一套校验（Bearer、真过期、scope 含 agent.default）。
function parseGrant(body, previousRefreshToken) {
  const accessToken = typeof body.access_token === "string" ? body.access_token : "";
  const refreshToken = typeof body.refresh_token === "string" ? body.refresh_token : previousRefreshToken ?? "";
  const tokenType = typeof body.token_type === "string" ? body.token_type : "";
  const expiresInSec = typeof body.expires_in === "number" ? body.expires_in : 0;
  const claims = accessToken ? jwtClaims(accessToken) : undefined;
  const rawScope = claims?.scope ?? claims?.scp ?? body.scope;
  const scopes = typeof rawScope === "string" ? rawScope.split(/\s+/).filter(Boolean) : [];
  if (!accessToken || !refreshToken || tokenType.toLowerCase() !== "bearer" || !expiresInSec) {
    throw new MinimaxError("invalid token response", "OAuth 服务端返回的 token 响应不完整。", 502);
  }
  if (scopes.length > 0 && !scopes.includes(DEFAULT_SCOPES[0])) {
    throw new MinimaxError(
      `unexpected scope "${scopes.join(" ")}"`,
      `服务端给的 scope 不含 ${DEFAULT_SCOPES[0]}，这个会话用不了这个网关。`,
      502
    );
  }
  return {
    accessToken,
    refreshToken,
    tokenType: "Bearer",
    scopes: scopes.length ? scopes : [...DEFAULT_SCOPES],
    expiresInSec,
    ...(typeof claims?.sub === "string" ? { subject: claims.sub } : {}),
    ...(typeof claims?.account_id === "string" ? { accountId: claims.account_id } : {}),
  };
}
// shared.ts sessionFromGrant：会话记录形状与 TS 同字段（store 落点见 sessionKey）。
async function sessionFromGrant(host, grant, previous) {
  const now = nowOf(host);
  const region = await regionOf(host, previous?.region);
  return {
    schemaVersion: 1,
    clientId: await clientIdOf(host),
    audience: await audienceOf(host),
    scopes: grant.scopes,
    region,
    accessToken: grant.accessToken,
    refreshToken: grant.refreshToken,
    tokenType: grant.tokenType,
    expiresAtMs: now + grant.expiresInSec * 1000,
    generation: num(previous?.generation ?? 0) + 1,
    loginAtMs: num(previous?.loginAtMs ?? 0) || now,
    refreshedAtMs: now,
    ...(grant.subject ? { subject: grant.subject } : {}),
    ...(grant.accountId ? { accountId: grant.accountId } : {}),
  };
}
async function sha256Base64Url(host, text) {
  const fn = host?.crypto?.sha256;
  if (typeof fn !== "function") {
    throw new MinimaxError("宿主未提供 crypto.sha256 原语，无法生成 PKCE 挑战（见偏离条4）", "config", 500);
  }
  const v = fn.call(host.crypto, text);
  const digest = v && typeof v.then === "function" ? await v : v;
  // 原语回 digest 的三种常见形状都认：base64url 字符串、hex 字符串、字节数组。
  if (typeof digest === "string") {
    if (/^[0-9a-fA-F]{64}$/.test(digest)) {
      const bytes = [];
      for (let i = 0; i < digest.length; i += 2) bytes.push(parseInt(digest.slice(i, i + 2), 16));
      return base64UrlEncodeBytes(bytes);
    }
    return digest.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  if (Array.isArray(digest) || digest instanceof Uint8Array) return base64UrlEncodeBytes([...digest]);
  throw new MinimaxError("host.crypto.sha256 返回了不认得的形状", "config", 500);
}
async function codeVerifierOf(host) {
  const rb = host?.crypto?.randomBytes;
  if (typeof rb === "function") {
    const v = rb.call(host.crypto, 32);
    const bytes = v && typeof v.then === "function" ? await v : v;
    if (Array.isArray(bytes) || bytes instanceof Uint8Array) return base64UrlEncodeBytes([...bytes]);
    if (typeof bytes === "string") return bytes;
  }
  if (typeof host?.uuid === "function") {
    // 宿主 uuid 是 crypto/rand 出的（go pluginrt newUUID 同源），64 字符 verifier 合 RFC 7636 字符集。
    return String(host.uuid()).replace(/-/g, "") + String(host.uuid()).replace(/-/g, "");
  }
  throw new MinimaxError("宿主未提供随机源（host.uuid），无法生成 PKCE verifier", "config", 500);
}
// device.ts startDeviceAuthorization：RFC 8628 + PKCE S256。
async function startDeviceAuthorization(host) {
  const region = await regionOf(host);
  const origin = await oauthOriginOf(host, region);
  const codeVerifier = await codeVerifierOf(host);
  const codeChallenge = await sha256Base64Url(host, codeVerifier);
  const r = await postForm(host, `${origin}/oauth2/device/code`, {
    client_id: await clientIdOf(host),
    scope: (await scopesOf(host)).join(" "),
    audience: await audienceOf(host),
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  });
  if (!r.ok) throw new MinimaxError(`device code failed (${r.error ?? `HTTP ${r.status}`})`, "拿不到 device code。", 502);
  const body = r.body;
  const userCode = typeof body.user_code === "string" ? body.user_code : "";
  const deviceCode = typeof body.device_code === "string" ? body.device_code : userCode;
  const verificationUri =
    (typeof body.verification_uri === "string" ? body.verification_uri : "") ||
    (typeof body.verification_url === "string" ? body.verification_url : "");
  const expiresInSec = typeof body.expires_in === "number" ? body.expires_in : 300;
  const intervalSec = typeof body.interval === "number" ? body.interval : 5;
  if (!deviceCode || !userCode || !verificationUri) {
    throw new MinimaxError("invalid device authorization response", "device code 响应格式不对。", 502);
  }
  return {
    deviceCode,
    codeVerifier,
    userCode,
    verificationUri,
    ...(typeof body.verification_uri_complete === "string" ? { verificationUriComplete: body.verification_uri_complete } : {}),
    expiresInSec,
    intervalSec,
    ...(deviceCode === userCode ? { pollingParameter: "user_code" } : {}),
  };
}
// device.ts pollDeviceTokenOnce：只答这一问，等待节奏归调用方。
async function pollDeviceTokenOnce(host, auth) {
  const region = await regionOf(host);
  const origin = await oauthOriginOf(host, region);
  const r = await postForm(host, `${origin}/oauth2/token`, {
    grant_type: DEVICE_GRANT,
    ...(auth.pollingParameter === "user_code" ? { user_code: auth.userCode } : { device_code: auth.deviceCode }),
    client_id: await clientIdOf(host),
    code_verifier: auth.codeVerifier,
  });
  const status = typeof r.body.status === "string" ? r.body.status : "";
  if (r.ok && status === "pending") return { state: "pending" };
  if (r.ok && status === "slow_down") return { state: "slow_down" };
  if (r.ok && (status === "denied" || status === "access_denied")) return { state: "denied", message: "授权被拒绝或在浏览器里取消了。" };
  if (r.ok && (status === "expired" || status === "expired_token")) return { state: "expired", message: "device code 已超时，请重新发起登录。" };
  if (r.ok) return { state: "approved", session: await sessionFromGrant(host, parseGrant(r.body), null) };
  if (r.error === "authorization_pending") return { state: "pending" };
  if (r.error === "slow_down") return { state: "slow_down" };
  throw new MinimaxError(r.error ?? "device_authorization_failed", `轮询被服务端拒绝（${r.error ?? `HTTP ${r.status}`}）。`, 502);
}
// login.ts minimaxLoginFlow 的平移（begin/poll/commit 三步；commit 是唯一落库点）。
export const loginFlow = {
  method: "device",
  label: "minimax",
  timeoutMs: DEVICE_POLL_TIMEOUT_MS,
  pollIntervalMs: DEVICE_POLL_INTERVAL_MS,
  async begin(hostArg, _ctx) {
    const host = resolveHostArg(hostArg);
    if (!host?.http?.fetch) throw new MinimaxError("宿主未提供 host.http.fetch，无法发起设备登录", "config", 500);
    const auth = await startDeviceAuthorization(host);
    return {
      method: "device",
      authorizationUrl: auth.verificationUriComplete ?? `${auth.verificationUri}?code=${auth.userCode}`,
      userCode: auth.userCode,
      expiresAtMs: nowOf(host) + auth.expiresInSec * 1000,
      message: "请在浏览器中打开上方链接并完成授权，之后此处会自动显示为已登录。",
      // 半凭据原样携带（TS 同形状）：登录等在面板里的那段时间不落 store。
      state: { auth },
    };
  },
  async poll(hostArg, _ctx, ticket) {
    const host = resolveHostArg(hostArg);
    if (!host?.http?.fetch) throw new MinimaxError("宿主未提供 host.http.fetch，无法轮询设备登录", "config", 500);
    const auth = ticket?.state?.auth;
    if (!auth || typeof auth !== "object") throw new MinimaxError("登录票据里没有 device 授权状态", "config", 500);
    const r = await pollDeviceTokenOnce(host, auth);
    if (r.state === "approved") return { state: "approved", session: r.session };
    if (r.state === "denied") return { state: "failed", message: r.message };
    if (r.state === "expired") return { state: "expired", message: r.message };
    if (r.state === "slow_down") {
      // TS 在这里等 5s 再回 pending；一次 poll 最多等一个 pollIntervalMs。
      await sleepOf(DEVICE_POLL_INTERVAL_MS, host);
    }
    return { state: "pending" };
  },
  async commit(hostArg, ctx, session) {
    const host = resolveHostArg(hostArg);
    if (!host?.store?.set) throw new MinimaxError("宿主未提供 host.store，无法保存会话", "config", 500);
    const accountId = String(ctx?.accountId ?? ctx?.id ?? "minimax");
    await saveSession(host, session, accountId);
    // TS commit 回 providerSecretId(accountId)（无后缀即 session 行键）。
    return sessionKey(accountId);
  },
};

// startup 面（TS session.ts minimaxSession：ensure/describe）。§3 表形状 startup.ensure/describe。
export const startup = {
  async ensure(accountRef) {
    const host = currentHost();
    if (!host) throw new MinimaxError("宿主未绑定 host，无法确保会话", "config", 500);
    const accountId = String(accountRef?.accountId ?? accountRef?.id ?? "minimax");
    if ((await loadSession(host, accountId)) !== null) return "present";
    // 无会话自跑设备流（session.ts 的 login）：轮询到终态为止，deadline 用上游给的 expiresInSec。
    const auth = await startDeviceAuthorization(host);
    host.log?.info?.(
      `[minimax] startup login for ${accountId}: open ${auth.verificationUriComplete ?? `${auth.verificationUri}?code=${auth.userCode}`} (waiting for approval, up to ${Math.round(auth.expiresInSec / 60)} min)`
    );
    const deadline = nowOf(host) + auth.expiresInSec * 1000;
    let intervalMs = auth.intervalSec * 1000;
    while (nowOf(host) < deadline) {
      const r = await pollDeviceTokenOnce(host, auth);
      if (r.state === "approved") {
        await saveSession(host, r.session, accountId);
        return "logged-in";
      }
      if (r.state === "denied") throw new MinimaxError("access_denied", r.message, 503);
      if (r.state === "expired") throw new MinimaxError("expired_token", r.message, 503);
      if (r.state === "slow_down") intervalMs += 5000;
      await sleepOf(intervalMs, host);
    }
    throw new MinimaxError("expired_token", "device code 已超时，请重新发起登录。", 503);
  },
  async describe(accountRef) {
    const host = currentHost();
    if (!host) throw new MinimaxError("宿主未绑定 host，无法读取会话", "config", 500);
    const accountId = String(accountRef?.accountId ?? accountRef?.id ?? "minimax");
    const session = await loadSession(host, accountId);
    if (!session) throw new MinimaxError(loginHintText(accountId), "auth", 401);
    const cred = credentialOf(host, session);
    return `generation ${cred.generation}, expires in ${Math.round(cred.remainingMs / 60000)} min`;
  },
};

// ---------------------------------------------------------------------------
// 签到（checkin.ts runMiniMaxBenefits 的平移；§3 无钩子面，导出留宿主接线，见偏离条12）
// ---------------------------------------------------------------------------
const SIGNIN_CLAIMABLE = 2;
const SIGNIN_CLAIMED = 3;
const CLAIM_ALREADY_CLAIMED = 2;
function claimableDayOf(panel) {
  if (!panel?.days?.length) return null;
  return panel.days.find((d) => d.status === SIGNIN_CLAIMABLE) ?? null;
}
function claimedTodayOf(panel) {
  if (!panel?.days?.length) return false;
  const today = panel.days.find((d) => d.is_today);
  return today?.status === SIGNIN_CLAIMED;
}
function streakOf(panel) {
  if (!panel?.days?.length) return 0;
  const sorted = [...panel.days].sort((a, b) => a.day_no - b.day_no);
  const todayIndex = sorted.findIndex((d) => d.is_today);
  if (todayIndex < 0) return 0;
  const todayStatus = sorted[todayIndex]?.status;
  let index = todayStatus === SIGNIN_CLAIMED ? todayIndex : todayStatus === SIGNIN_CLAIMABLE ? todayIndex - 1 : -1;
  if (index < 0) return 0;
  let count = 0;
  for (; index >= 0; index -= 1) {
    if (sorted[index]?.status !== SIGNIN_CLAIMED) break;
    count += 1;
  }
  return count;
}
async function fetchUserIdOf(host, token, region) {
  // checkin.ts fetchUserId：只认 data.userInfo.realUserID（userID 是另一账号 id，带上会被拒）。
  const origin = await resolveHost(host, { setting: "MINIMAX_PUBLIC_GATEWAY", shared: "MINIMAX_API_BASE", defaults: PUBLIC_GATEWAYS, region });
  const nowMs = nowOf(host);
  const second = Math.floor(nowMs / 1000);
  const query = formBody([
    ["device_platform", "mcode"],
    ["biz_id", "3"],
    ["app_id", "3001"],
    ["version_code", "22201"],
    ["is_desktop", "1"],
    ["desktop_version", await cfgString(host, "MINIMAX_APP_VERSION", APP_VERSION_DEFAULT)],
    ["unix", String(nowMs)],
    ["timezone_offset", timezoneOffsetSeconds()],
    ["sys_language", regionLanguage(region)],
    ["lang", regionLanguage(region)],
    ["device_id", "0"],
    ["os_name", (await cfgString(host, "MINIMAX_OS_NAME", "")) || osNameOf()],
    ["browser_name", "mcode"],
    ["user_id", "0"],
    ["client", "mcode"],
  ]);
  try {
    const r = await host.http.fetch(`${origin}${USER_INFO_PATH}?${query}`, {
      headers: {
        Accept: "application/json",
        "User-Agent": "MiniMaxCode",
        Authorization: `Bearer ${token}`,
        "x-timestamp": String(second),
        "x-signature": await md5Of(host, `${second}${SIGNATURE_SALT}`),
      },
    });
    const body = parseJson(respText(r)) ?? {};
    return String(body?.data?.userInfo?.realUserID ?? "");
  } catch {
    return "";
  }
}
async function checkinCall(host, path, method, token, userId, region) {
  const origin = await resolveHost(host, { setting: "MINIMAX_PUBLIC_GATEWAY", shared: "MINIMAX_API_BASE", defaults: PUBLIC_GATEWAYS, region });
  const req = await buildSignedRequest(host, origin, path, method, token, userId, region, nowOf(host));
  req.method = method;
  req.path = path;
  let r;
  try {
    r = await host.http.fetch(req.url, { method, headers: req.headers, body: req.body });
  } catch (e) {
    return { status: 0, body: { msg: e instanceof Error ? e.message : String(e) } };
  }
  const text = respText(r);
  let body = parseJson(text);
  if (body === null) body = text ? { raw: text.slice(0, 300) } : null;
  return { status: respStatus(r), body };
}
export async function benefits(accountRef) {
  const host = currentHost();
  const providerId = String(accountRef?.accountId ?? accountRef?.id ?? "minimax");
  const at = () => new Date(nowOf(host ?? currentHost())).toISOString();
  const report = [];
  let token = "";
  let region = "cn";
  try {
    if (!host) throw new MinimaxError("宿主未绑定 host", "config", 500);
    const session = await loadSession(host, providerId);
    if (!session) throw new MinimaxError(loginHintText(providerId), "auth", 401);
    const cred = credentialOf(host, session);
    token = cred.accessToken;
    region = await regionOf(host, cred.region);
  } catch {
    return { upstream: providerId, ok: false, credits: 0, report: ["未找到 MiniMax 登录态"], at: at() };
  }
  if (!token) return { upstream: providerId, ok: false, credits: 0, report: ["未找到 MiniMax 登录态"], at: at() };
  const userId = await fetchUserIdOf(host, token, region);
  const statusRes = await checkinCall(host, SIGNIN_STATUS_PATH, "GET", token, userId, region);
  const panel = statusRes.body?.data ?? null;
  if (statusRes.status !== 200 || !panel) {
    report.push(`查签到状态失败（HTTP ${statusRes.status}）`);
    return { upstream: providerId, ok: false, credits: 0, report, at: at() };
  }
  if (claimedTodayOf(panel)) {
    report.push("今日已签到", `连签 ${streakOf(panel)} 天`);
    return { upstream: providerId, ok: true, credits: 0, signedIn: true, report, at: at() };
  }
  const day = claimableDayOf(panel);
  if (!day) {
    report.push("今天没有可签到的那一天");
    return { upstream: providerId, ok: true, credits: 0, report, at: at() };
  }
  const claimRes = await checkinCall(host, SIGNIN_CLAIM_PATH, "POST", token, userId, region);
  const claim = claimRes.body?.data ?? null;
  if (claimRes.status !== 200 || !claim) {
    report.push(`签到失败（HTTP ${claimRes.status}）`);
    return { upstream: providerId, ok: false, credits: 0, report, at: at() };
  }
  if (claim.claim_result === CLAIM_ALREADY_CLAIMED) {
    report.push("今日已领过");
    return { upstream: providerId, ok: true, credits: 0, signedIn: true, report, at: at() };
  }
  const points = Number(claim.points ?? day.points ?? 0);
  const bonus = Number(day.bonus_points ?? 0);
  report.push(`签到 +${points} 点${bonus ? `（含奖励 ${bonus}）` : ""}`, `连签 ${streakOf(claim.panel ?? panel)} 天`);
  return { upstream: providerId, ok: true, credits: points, signedIn: true, report, at: at() };
}

// quota 面走 quotaProbe 导出（统一形状 §3.1，health 已退役）。kind.refresh 由宿主调度（见偏离条12）。
