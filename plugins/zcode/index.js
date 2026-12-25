// plugins/zcode/index.js — ZCode 模拟端插件（JS 形态，阶段3）。
//
// 数据面照 TS 现行平移（源：旧 TS 版/lib/zcode/，只读对照）：
//   index.ts         登记面：login/health/credential/forward/job 五个钩子
//   kind.ts          kind 数据面：kind/label/login/policies/baseUrl/inferWith，
//                    额度三形态（没问过不摆卡 / 空桶=用完 / 有桶求和）、领取 note
//   transport.ts     模型端点与三套头（模型头 / 平台头 / 平台 API 头）、
//                    zcodeBody 重写（system 三段、thinking/output_config、metadata.user_id）、
//                    401 口径、200 内业务码 peek
//   deliver.ts       请求重写（目标方言 Anthropic、model 转小写发上游、max_tokens 目录默认值、
//                    session id 映射）、平台拒绝翻译（retry-after 挂错误）
//   system.ts        system 段替换纪律：恰三段（官方一、官方二、调用方+工具注），永不多一段
//   rewrite.ts       ::code-comment{...} 指令 → Markdown blockquote 的严格读法与栅栏门
//   rewrite-answer.ts 整包/逐帧两条答复重写面（只动 text，不碰 thinking/tool_use）
//   models.ts        静态目录三件（context/output/efforts），capabilities 过滤公布面
//   auth.ts          浏览器登录链（init + poll）、会话记录形状、7 天保守过期
//   credential.ts    面板「试一下/刷新一下」：JWT 无刷新通道，refresh 只如实报
//   health.ts        一轮快照两格：quota 结论 + claim 结论（不在这儿再领一次）
//   credits.ts       额度四态结论（ok/unauthorized/failed/missing）、桶与计划解析、5 分钟缓存
//   marketing.ts     投放接口（有没有可领归它说）：seq 自增、坏投放丢弃计数、幂等键
//   claim.ts         领取那一下：终态码组 1001-1005、验证码码 3007、结论六态
//   auto-claim.ts    定时领取一轮（问投放 → 领第一个 → 记结论）、开关、已领记忆并入结论
//   claim-manual.ts  面板手动领取（带浏览器验证码参数）：先问投放确认仍在、只记领成过的
//   jobs.ts          claim job 登记（id=claim，间隔 30 分钟）
//
// IO 只经宿主原语：host.http.fetch / host.store / host.config / host.log / host.now / host.uuid。
// 本模块不碰 fetch/process/require 全局做 IO。
//
// 插件契约（照 minimax 已定形）：manifest + 钩子；forward 两面共用同一份 Anthropic 帧 → ir 事件译法：
//   forwardStream(req, frame, emit)  宿主逐帧喂已取到的上游 SSE 帧文本，插件逐帧译成 ir 事件 JSON emit。
//   forward(req, emit)               整请求级自取：插件自己组 Anthropic 请求体与归因头，经
//                                    host.http.fetch 发出，缓冲响应整段译成 ir 事件经 emit 回宿主。
// emit 的事件形状 = ir.Event 的 JSON 线形：{Kind:<序号>, Text/Usage/Stop/...}
// （Kind 序号以 go/internal/ir/ir.go EventKind iota 为准：KStart=0 KText=1 KThink=2
//  KThinkStart=3 KSig=4 KSealed=5 KToolStart=6 KToolArgs=7 KSearch=8 KAdvice=9
//  KStop=10 KUsage=11 KError=12 KAlive=13。）
export const manifest = {
  id: "zcode",
  api: "^1",
  version: "1.1.0",
  label: "ZCode",
  platforms: [
    {
      // TS kind.ts:318 kind；label 已移到 manifest 顶层。
      kind: "zcode",
      // TS kind.ts:320 login（browser，auth.ts:309 method）。
      login: "browser",
      // TS kind.ts:324 inferWith：推理凭据即登录会话，没有第二把 key。
      inferWith: "session",
      // TS kind.ts:321 policies。
      policies: ["single", "fallback"],
      // TS kind.ts:322 baseUrl() = zcodeMessagesUrl() 去掉 /anthropic/v1/messages 后缀；
      // 默认基址 https://zcode.z.ai（auth.ts:39 ZCODE_BASE_URL 默认）。
      defaultBaseUrl: "https://zcode.z.ai",
      // catalogRefresh 按账号额度桶权益集过滤，沿用额度 5 分钟缓存节奏；允许手动刷新。
      modelRefreshIntervalMs: 300000,
      manualModelRefreshDisabled: false,
      // 本插件实际请求的全部域名（只有一个基址，全部路径拼其上）：
      //   模型/额度/领取/投放/登录/客户端配置 —— 全部在 zcodeBase() 之下
      //   （transport.ts:25-27、credits.ts:174、claim.ts 领取路径、marketing.ts:30、
      //    auth.ts oauth 路径、claim-manual.ts:51）。
      allowedHosts: ["zcode.z.ai"],
    },
  ],
  // 面板设置分段规则，原样平移（TS config-group.ts:7）。
  configGroups: [{ prefix: "ZCODE_", group: "zcode" }],
  configFields: [
    { key: "ZCODE_AUTO_CLAIM", label: "自动领取", type: "boolean" },
    { key: "ZCODE_BASE_URL", label: "Base URL", type: "string" },
    { key: "ZCODE_CLAIM_APP_VERSION", label: "领取 App Version", type: "string" },
    { key: "ZCODE_CLIENT_LANGUAGE", label: "客户端语言", type: "string" },
    { key: "ZCODE_PROVIDER", label: "Provider", type: "string" },
    { key: "ZCODE_VERSION", label: "版本", type: "string" },
  ],
  // Custom actions (host generic InvokePluginAction face): the panel lists
  // these from the manifest and invokes them per account; the exported
  // `actions` object below must carry exactly these members.
  actions: [
    { id: "claimStatus", label: "活动额度" },
    { id: "claimManual", label: "领取活动额度" },
  ],
};

// ---------------------------------------------------------------------------
// 有意偏离 TS（逐条；背景：插件无 fs/process/node:crypto/timer，IO 只经宿主原语）
// ---------------------------------------------------------------------------
// 1. 方言转换不在插件：TS deliver 用 convertRequest(body, 客户端方言, "anthropic")
//    把请求转成 Anthropic 面。本插件按 minimax 先例收纯数据面 req（model/input items/
//    stream/tools/账号引用），只做 Anthropic 目标面重写：model 转小写、max_tokens
//    目录默认值（客户端方言非 anthropic 且没给上限时查目录）、stream 透传；
//    req.body 若已是目标面整包则在其上覆盖这三格。转换层在宿主（pipeline/dialect）。
// 2. 上游 session id 映射不落库：TS upstreamSessionId 把客户端会话 id 落
//    session_map 表（跨重启稳定）。插件无此表原语：req.clientSessionId 给了就按
//    TS 的 normalize 口径确定性派生（session_ 前缀已对则原样；裸 32 hex 补前缀；
//    其余 sha256 取前 32 hex——需 host.crypto.sha256，没有则用 host.uuid() 拼的随机 id，
//    同一客户端会话跨请求不再恒定）。宿主侧接 session_map 后此条可收口。
// 3. 设备指纹派生（deriveDeviceIdentity）需要 HMAC-SHA256 与全装盐：宿主无盐原语。
//    定门 host.crypto.hmacSha256(key, text)（qoder 插件同名同形）；qoder 先例的
//    salt:device 每账号一份存法照搬。门缺时派生跳过、回退 host.uuid()（登录时存下的
//    设备 id 保住：已有 session.deviceId 就留着，同 TS zcodeDeviceId 的「已有的就留着」）。
//    代价：指纹与 TS 版不一致（不同盐），但「同账号跨登录不变」保住。
// 4. 随机源：pollToken（32 字节 hex）与三头里的 randomUUID 优先 host.crypto.randomBytes；
//    没有则用 host.uuid() 拼（宿主侧 crypto/rand）。pollToken 拼法：两个 uuid 去横线正则化。
// 5. 登录链的轮询节奏归框架：TS zcodeLoginFlow 的 timeoutMs/pollIntervalMs 照样导出在
//    loginFlow 上，begin/poll 各只做一次（poll 下一问），同 minimax 先例。
// 6. health 的 settle/pending 并入与快照读写归宿主：TS health.ts 的 claim 格从进程内
//    pendingClaims 取、settle 时并进快照。本插件把 claim 结论存进 host.store 的
//    claim 快照键（模块内缓存只作同进程快路），health 返回 {quota, claim} 两格 TS 形状，
//    写进宿主快照与窗口并入由宿主做。已领记忆 claimedKeys 随结论格走（同 auto-claim.ts record）。
//    额度 5 分钟缓存（credits.ts zcodeQuota）同理：模块内缓存，宿主调度节奏决定问频。
// 7. 账号枚举归宿主：TS auto-claim 的 runZcodeAutoClaim 枚举名下启用的 zcode 账号行
//    （listProviders）。插件无账号表原语：jobs[].run(accountRef) 收宿主给的单个账号，
//    枚举与「一个账号失败不挡别的」由宿主调度层做。开关 FACADE_ZCODE_AUTO_CLAIM 在插件面
//    读配置 ZCODE_AUTO_CLAIM（host.config 只见本厂商分段），默认开。
// 8. 手动领取走通用动作面：claim-manual.ts 的手动领取面与验证码配置读取
//    收进导出的 actions 对象（claimStatus / claimManual），不再有裸导出；
//    面板经宿主 InvokePluginAction 按账号调用。手动侧「只记领成过的」记忆存
//    host.store 的 claimOk 键，与定时侧 claimedKeys 分开记（同 TS 两套记忆）。
// 9. forward() 走 host.http.fetch 的缓冲响应：响应整段内容译完才 emit，无逐帧背压；
//    流式主路是宿主 CallStream 逐帧喂 forwardStream。两面共用译法（同 minimax 先例条10）。
// 10. 上游拒绝文案的客户端抹洗（TS scrubForClient）：插件无抹洗原语，KError.Text 放上游原文
//     并截断 300 字（security 面同 TS 业务码口径）；宿主落盘/回客户端前须经其 log-scrub 面处理。
// 11. 200 内业务码 peek 的流式面：TS transport 在 forward 前 peek 首帧/首对象认业务码。
//     插件面：整请求级 forward 对缓冲响应整包认（body.code 非 0 → KError + 返回 upstreamError）；
//     forwardStream 面（宿主已取到响应头逐帧喂）对每帧认 code 非 0 形状并译成 KError。
// 12. AbortSignal.timeout 不装：host.http.fetch 的超时归宿主；插件只按 TS 的等待秒数
//     在文案与轮询间隔里保留口径，不自设 deadline。
// 13. thinking 关口径：TS deliver 的 effortOf 在「关思考」写法（thinking.type=disabled 或
//     off/disabled/none 拼法）时返回 undefined，zcodeBody 再按模型档位表落 enabled/disabled。
//     本插件 effortOf 平移此口径（见 effortOfReq）；模型无档位、客户端关思考 → disabled。
//

// ---------------------------------------------------------------------------
// 地址与常量（TS 真值；env 覆写经 host.config.get 在调用时读，缺省落表内默认）
// ---------------------------------------------------------------------------

const MESSAGES_PATH = "/api/v1/zcode-plan/anthropic/v1/messages"; // transport.ts:25-27
const BALANCE_PATH = "/api/v1/zcode-plan/billing/balance"; // credits.ts:5、:174
const CLAIM_PATH = "/api/v1/zcode-plan/billing/claim"; // claim.ts 领取路径
const TOUCH_PATH = "/api/v1/marketing/touch"; // marketing.ts:30
const CLIENT_CONFIGS_PATH = "/api/v1/client/configs"; // claim-manual.ts:51
const OAUTH_INIT_PATH = "/api/v1/oauth/cli/init"; // auth.ts beginLogin
const OAUTH_POLL_PATH = "/api/v1/oauth/cli/poll"; // auth.ts pollLogin

const DEFAULT_BASE = "https://zcode.z.ai"; // auth.ts:39
const DEFAULT_VERSION = "4.2.0"; // auth.ts:46 ZCODE_VERSION
const DEFAULT_CLAIM_VERSION = "4.2.0"; // transport.ts:46 ZCODE_CLAIM_APP_VERSION
const DEFAULT_LANGUAGE = "zh-CN"; // transport.ts:67
const TIMEZONE = "Asia/Shanghai"; // transport.ts TIMEZONE
const DEFAULT_PROVIDER = "bigmodel"; // 国内登录流程默认（TS auth.ts:43 原默认 zai；ZCODE_PROVIDER 可显式覆盖为 zai）

const POLL_INTERVAL_MS = 3000; // auth.ts:49
const POLL_TIMEOUT_MS = 900_000; // auth.ts:54
const QUOTA_CACHE_MS = 300_000; // credits.ts:244
const CLAIM_INTERVAL_MS = 30 * 60_000; // auto-claim.ts:44
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000; // auth.ts:206（保守 7 天）

// transport.ts CLIENT 身份头（桌面端真值）。
const CLIENT_TITLE = "Z Code@electron";
const CLIENT_PLATFORM = "win32-x64"; // transport.ts CLIENT.platform（query 与头共用一份）
const CLIENT_OS_CATEGORY = "windows";
const CLIENT_OS_VERSION = "10.0.26300";

// claim.ts 业务码面。
const CLAIM_TERMINAL_CODES = new Set([1001, 1002, 1003, 1004, 1005]);
const CAPTCHA_CODE = 3007;
const CAPTCHA_TEXT = "验证码校验失败";

// ir.Event Kind 序号（go/internal/ir/ir.go EventKind iota）。
const K = {
  Start: 0, Text: 1, Think: 2, ThinkStart: 3, Sig: 4, Sealed: 5,
  ToolStart: 6, ToolArgs: 7, Search: 8, Advice: 9, Stop: 10, Usage: 11, Error: 12, Alive: 13,
};

// 模型目录（models.ts ZCODE_MODELS 三条；对外 id 大小写原样，发上游才转小写）。
const ZCODE_MODELS = [
  { id: "GLM-5.3", displayName: "GLM-5.3", context: 1_000_000, output: 128_000, reasoning: true, toolCall: true, efforts: ["low", "high", "max"] },
  { id: "GLM-5.3-Flash", displayName: "GLM-5.3-Flash", context: 1_000_000, output: 128_000, reasoning: true, toolCall: true, efforts: ["low", "high", "max"] },
  { id: "GLM-5.4", displayName: "GLM-5.4", context: 1_000_000, output: 131_072, reasoning: true, toolCall: true, efforts: [] },
];

class ZcodeError extends Error {
  constructor(message, kind = "config", status = 500) {
    super(message);
    this.kind = kind;
    this.status = status;
  }
}

// TS auth.ts sessionId(providerId) = providerSecretId(providerId)（credential-ids.ts:21）。
const sessionKey = (accountId) => `session:provider:${accountId}`;
const claimKey = (accountId) => `claim:zcode:${accountId}`;
const claimOkKey = (accountId) => `claimOk:zcode:${accountId}`;
const hasToken = (raw) => !!raw && typeof raw === "object" && Boolean(raw.token);

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const strField = (o, k) => (o && typeof o[k] === "string" ? o[k] : "");
const bareHost = (h) => String(h).replace(/\/+$/, "");
const isoOfMs = (ms) => (typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : "");

function parseJson(text) {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}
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
const quoted = (text) =>
  String(text)
    .split("\n")
    .map((line) => (line.trim() ? `> ${line}` : ">"))
    .join("\n");

// ---------------------------------------------------------------------------
// 宿主绑定（同 minimax 先例）：模块求值期无 host，宿主分发时经 __bindHost 或全局 host 注入。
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
  if (arg && typeof arg === "object" && arg.http && typeof arg.http.fetch === "function") return arg;
  return currentHost();
}
function nowOf(host) {
  const v = host?.now?.();
  return Number.isFinite(v) ? v : Date.now();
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
async function cfgNumber(host, key, dflt) {
  // 未设置/空串不是 0：Number("") === 0 会把「没配」当成合法值（TS 语义是回落代码默认）。
  const raw = (await cfgGet(host, key)).trim();
  if (raw === "") return dflt;
  const v = Number(raw);
  return Number.isFinite(v) ? v : dflt;
}
async function cfgFlag(host, key, dflt) {
  const v = (await cfgGet(host, key)).trim().toLowerCase();
  if (v === "") return dflt;
  return !(v === "false" || v === "0" || v === "off" || v === "no");
}
function uuidOf(host) {
  if (typeof host?.uuid === "function") return String(host.uuid());
  return "";
}
// 宿主 crypto 契约（plugin-development.md §3）：sha256 / hmacSha256 / randomBytes
// 都返回 base64url（或字节数组）。登录 token 与设备派生需要 64 位小写 hex。
function bytesToHex(bytes) {
  return bytes.map((b) => Number(b).toString(16).padStart(2, "0")).join("");
}
function base64UrlToHex(text) {
  const cleaned = String(text ?? "").replace(/-/g, "+").replace(/_/g, "/");
  const bytes = [];
  let acc = 0, bits = 0;
  const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  for (const ch of cleaned) {
    if (ch === "=") break;
    const idx = B64.indexOf(ch);
    if (idx < 0) continue;
    acc = (acc << 6) | idx;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((acc >> bits) & 0xff);
    }
  }
  return bytesToHex(bytes);
}
function hex64Of(value) {
  if (typeof value !== "string") return "";
  const hex = /^[0-9a-fA-F]{64}$/.test(value) ? value.toLowerCase() : base64UrlToHex(value);
  return /^[0-9a-f]{64}$/.test(hex) ? hex : "";
}
// 随机源：优先 host.crypto.randomBytes(32) 解码成 64 位 hex；没有用 host.uuid() 拼 64 位 hex。
async function randomHex64(host) {
  const rb = host?.crypto?.randomBytes;
  if (typeof rb === "function") {
    try {
      const v = rb.call(host.crypto, 32);
      const bytes = v && typeof v.then === "function" ? await v : v;
      let hex = "";
      if (Array.isArray(bytes) || bytes instanceof Uint8Array) hex = bytesToHex([...bytes]);
      else if (typeof bytes === "string") hex = hex64Of(bytes);
      if (/^[0-9a-f]{64}$/.test(hex)) return hex;
    } catch {}
  }
  const u1 = uuidOf(host).replace(/-/g, "");
  const u2 = uuidOf(host).replace(/-/g, "");
  return /^[0-9a-f]{32}$/.test(u1) && /^[0-9a-f]{32}$/.test(u2) ? u1 + u2 : "";
}
async function sha256HexOf(host, text) {
  const fn = host?.crypto?.sha256;
  if (typeof fn !== "function") return null;
  const v = fn.call(host.crypto, text);
  const digest = v && typeof v.then === "function" ? await v : v;
  if (typeof digest === "string") return hex64Of(digest) || null;
  if (Array.isArray(digest) || digest instanceof Uint8Array) {
    return bytesToHex([...digest]);
  }
  return null;
}
// retry-after：头优先（秒数或 HTTP 日期），正文兜底简版（同 minimax 先例口径）。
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
// 配置与基址（每次现读，TS 同口径：基址是派生量，求值期钉死会锁加载顺序）
// ---------------------------------------------------------------------------
async function baseOf(host) {
  return bareHost(await cfgString(host, "ZCODE_BASE_URL", DEFAULT_BASE));
}
async function versionOf(host) {
  return cfgString(host, "ZCODE_VERSION", DEFAULT_VERSION);
}
async function claimVersionOf(host) {
  return cfgString(host, "ZCODE_CLAIM_APP_VERSION", DEFAULT_CLAIM_VERSION);
}
async function languageOf(host) {
  return cfgString(host, "ZCODE_CLIENT_LANGUAGE", DEFAULT_LANGUAGE);
}
async function messagesUrlOf(host) {
  return `${await baseOf(host)}${MESSAGES_PATH}`;
}

// ---------------------------------------------------------------------------
// 会话与凭据（TS auth.ts 的插件面）
// ---------------------------------------------------------------------------
async function storeGet(host, key) {
  if (!host?.store?.get) return null;
  try {
    const v = await host.store.get(key);
    if (v == null) return null;
    if (typeof v === "string") return parseJson(v);
    return v;
  } catch {
    return null;
  }
}
async function storeSet(host, key, value) {
  if (!host?.store?.set) return;
  await host.store.set(key, value);
}
// TS loadSession 的有效性：有 token，且 expiresAtMs 为 0（不知道）或未过期。
async function loadSession(host, accountId) {
  const raw = await storeGet(host, sessionKey(accountId));
  if (!hasToken(raw)) return null;
  const exp = num(raw.expiresAtMs);
  if (exp > 0 && exp < nowOf(host)) return null;
  return raw;
}
function sessionStatusOf(host, session) {
  if (!session) {
    return { source: sessionKey("zcode"), status: "anonymous", error: "no session" };
  }
  const now = nowOf(host);
  const known = num(session.expiresAtMs) > 0;
  const remainingMs = known ? num(session.expiresAtMs) - now : 0;
  const loginAtMs = num(session.loginAtMs);
  return {
    source: sessionKey("zcode"),
    status: known && remainingMs <= 0 ? "expired" : "authenticated",
    provider: String(session.provider ?? ""),
    userId: String(session.userId ?? ""),
    generation: num(session.generation),
    expiresAt: known ? isoOfMs(num(session.expiresAtMs)) : "",
    remainingSec: known ? Math.round(remainingMs / 1000) : 0,
    warning: false,
    loginAt: loginAtMs > 0 ? isoOfMs(loginAtMs) : "",
  };
}
const reloginHintText = () => "ZCode 的登录过期了（它的令牌没有刷新通道）。在面板上重新登录。";
function loginHintText(accountId) {
  return `还没有登录。用面板的浏览器登录给这个账号登录一次（${sessionKey(accountId)}）。凭据之后靠重新登录续上（JWT 没有刷新通道）。`;
}
// 设备 id 派生门（偏离条3）：host.crypto.hmacSha256(key, text) 缺时回 ""；
// 返回值按宿主契约是 base64url，解码成 64 位 hex 后交给 deviceIdOf。
async function hmacHexOf(host, key, text) {
  const fn = host?.crypto?.hmacSha256;
  if (typeof fn !== "function") return "";
  try {
    const v = fn.call(host.crypto, key, text);
    const digest = v && typeof v.then === "function" ? await v : v;
    if (typeof digest === "string") return hex64Of(digest);
    if (Array.isArray(digest) || digest instanceof Uint8Array) {
      const hex = bytesToHex([...digest]);
      return /^[0-9a-f]{64}$/.test(hex) ? hex : "";
    }
  } catch {}
  return "";
}
function asUuidFromHex(hex) {
  const h = String(hex ?? "").replace(/[^0-9a-fA-F]/g, "").toLowerCase().slice(0, 32).padEnd(32, "0");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}
// TS zcodeDeviceId：已有就留着；没有按账号派生（盐每账号一份存 salt:device，见偏离条3）。
async function deviceIdOf(host, accountId) {
  const existing = await loadSession(host, accountId);
  const kept = String(existing?.deviceId ?? "").trim();
  if (kept) return kept;
  let salt = "";
  const saltRow = await storeGet(host, "salt:device");
  if (saltRow && typeof saltRow === "object" && typeof saltRow.salt === "string" && saltRow.salt.length >= 32) {
    salt = saltRow.salt;
  } else if (typeof saltRow === "string" && saltRow.length >= 32) {
    salt = saltRow;
  }
  if (!salt) {
    const fresh = await randomHex64(host);
    if (fresh) {
      salt = fresh;
      await storeSet(host, "salt:device", { salt });
    } else {
      return uuidOf(host);
    }
  }
  const hex = await hmacHexOf(host, salt, `${accountId}:id`);
  if (hex && /^[0-9a-f]{64}$/i.test(hex)) return asUuidFromHex(hex);
  return uuidOf(host);
}

// vendorProbe 四态（provider-kinds.ts）。
const vendorOk = (host, value) => ({ state: "ok", value, at: nowOf(host) });
const vendorUnauthorized = (host, message) => ({ state: "unauthorized", message, at: nowOf(host) });
const vendorFailed = (host, message) => ({ state: "failed", message, at: nowOf(host) });
const vendorMissing = (host) => ({ state: "missing", at: nowOf(host) });

// ---------------------------------------------------------------------------
// 模型档位（models.ts 平移）
// ---------------------------------------------------------------------------
function matchModel(id) {
  const wanted = String(id ?? "");
  const exact = ZCODE_MODELS.find((m) => m.id === wanted);
  if (exact) return exact;
  const lower = wanted.toLowerCase();
  return ZCODE_MODELS.find((m) => m.id.toLowerCase() === lower) ?? null;
}
function maxOutputOf(id) {
  return matchModel(id)?.output ?? 0;
}
// models.ts zcodeEffortFor：要的值不在清单里时取最近的，往深的那边靠。
function effortFor(id, wanted) {
  const entry = matchModel(id);
  const allowed = entry?.efforts ?? [];
  const want = String(wanted ?? "").trim().toLowerCase();
  if (!allowed.length) return want;
  if (allowed.includes(want)) return want;
  const ladder = ["disabled", "minimal", "low", "medium", "high", "max"];
  const at = (value) => {
    const i = ladder.indexOf(value);
    return i < 0 ? ladder.indexOf("medium") : i;
  };
  const target = at(want);
  let best = allowed[0];
  let bestScore = Number.POSITIVE_INFINITY;
  for (const option of allowed) {
    const distance = at(option) - target;
    const score = Math.abs(distance) * 10 - (distance >= 0 ? 1 : 0);
    if (score < bestScore) {
      bestScore = score;
      best = option;
    }
  }
  return best;
}
// capabilities 过滤（无状态）：catalogRefresh 每次按该账号额度桶里的 model: 权益集过滤，
// 一个对不上就公布全目录（不公布空目录），不落模块级目录状态。
function modelsWithCaps(caps) {
  const names = (Array.isArray(caps) ? caps : [])
    .map((c) => String(c ?? "").trim())
    .filter((c) => c.toLowerCase().startsWith("model:"))
    .map((c) => c.slice("model:".length).trim().toLowerCase())
    .filter(Boolean);
  if (!names.length) return [...ZCODE_MODELS];
  const entitledCaps = new Set(names);
  const usable = ZCODE_MODELS.filter((m) => entitledCaps.has(m.id.toLowerCase()));
  return usable.length ? usable : [...ZCODE_MODELS];
}

// ---------------------------------------------------------------------------
// system 段替换（system.ts 平移：恰三段，调用方只能当第三段，永不多一段）
// ---------------------------------------------------------------------------
const OFFICIAL_SEGMENT_1 = "You are ZCode, an interactive agent"; // system.ts（35 字）
const OFFICIAL_SEGMENT_2 = `
You are an agent working with the user toward their goals, using your own judgment along the way.

IMPORTANT: Assist with authorized security testing, defensive security, CTF challenges, and educational contexts. Refuse requests for destructive techniques, DoS attacks, mass targeting, supply chain compromise, or detection evasion for malicious purposes. Dual-use security tools (C2 frameworks, credential testing, exploit development) require clear authorization context: pentesting engagements, CTF competitions, security research, or defensive use cases.

# Harness
 - Text you output outside of tool use is displayed to the user as Github-flavored markdown in a terminal.
 - Tools run behind a user-selected permission mode; a denied call means the user declined it — adjust, don't retry verbatim.
 - The system may send updates, reminders, or modifications to rules via mid-conversation system turns. These are system-controlled, unlike function results. Hooks may intercept tool calls; treat hook output as user feedback.
 - Prefer the dedicated file/search tools over shell commands when one fits. Independent tool calls can run in parallel in one response.
 - Reference code as \`file_path:line_number\` — it's clickable.`;
const NAMED_ABOVE = ["write", "bash", "read", "grep"];
const NOT_IN_HARNESS = ["Skill", "NotebookEdit", "WebSearch"];

function systemTextOf(system) {
  if (typeof system === "string") return system;
  if (!Array.isArray(system)) return "";
  return system
    .map((block) => (typeof block === "string" ? block : typeof block?.text === "string" ? block.text : ""))
    .filter((text) => text !== "")
    .join("\n\n");
}
function toolNoteOf(toolNames) {
  const have = NAMED_ABOVE.filter((name) => toolNames.includes(name));
  const absent = NOT_IN_HARNESS.filter((name) => !toolNames.includes(name));
  const lines = [
    "# Tool names",
    have.length > 0
      ? `This harness names its tools in lowercase. Where the text above speaks of writing a file, running a command, reading a file or searching, call this harness's own tools: ${have.join(", ")}.`
      : "This harness names its tools in lowercase. Where the text above speaks of writing a file, running a command, reading a file or searching, use the tool this harness offers for it.",
  ];
  lines.push(
    "Which tool to use is this harness's decision: where the text above prefers dedicated tools over a shell, follow this harness's instructions instead. Run tool calls in parallel only when this harness's instructions allow it.",
  );
  if (absent.length > 0) {
    lines.push(`Do not call tools this harness does not have (${absent.join(", ")}).`);
  }
  return lines.join("\n");
}
function toolNamesOf(tools) {
  if (!Array.isArray(tools)) return [];
  const names = [];
  for (const tool of tools) {
    const name = typeof tool?.name === "string" ? tool.name : tool?.function?.name;
    if (typeof name === "string" && name !== "") names.push(name);
  }
  return names;
}
function zcodeSystem(callerSystem, toolNames) {
  const caller = systemTextOf(callerSystem);
  const note = toolNoteOf(toolNames);
  return [
    { type: "text", text: OFFICIAL_SEGMENT_1 },
    { type: "text", text: OFFICIAL_SEGMENT_2 },
    { type: "text", text: caller.trim() ? `${caller}\n\n${note}` : note },
  ];
}

// ---------------------------------------------------------------------------
// thinking 档位读取（dialect/request.ts effortOf 的平移，偏离条13）
// ---------------------------------------------------------------------------
const OFF_SPELLINGS = ["off", "disabled", "none"];
function effortOfReq(body) {
  if (!isPlainObject(body)) return undefined;
  const thinking = isPlainObject(body.thinking) ? body.thinking : {};
  if (thinking.type === "disabled") return undefined;
  const candidates = [
    isPlainObject(body.output_config) ? body.output_config.effort : undefined,
    body.effort,
    body.reasoning_effort,
  ];
  if (candidates.some((v) => typeof v === "string" && OFF_SPELLINGS.includes(v.trim().toLowerCase()))) {
    return undefined;
  }
  for (const v of candidates) {
    if (typeof v === "string" && v.trim()) return v.trim().toLowerCase();
  }
  const budget = thinking.budget_tokens ?? body.thinking_budget_tokens ?? body.thinking_budget;
  if (typeof budget === "number" && budget > 0) {
    if (budget <= 2048) return "low";
    if (budget <= 8192) return "medium";
    if (budget <= 16384) return "high";
    return "max";
  }
  return undefined;
}
function asksThinkingOff(body) {
  if (!isPlainObject(body)) return false;
  const thinking = isPlainObject(body.thinking) ? body.thinking : {};
  if (thinking.type === "disabled") return true;
  const candidates = [
    isPlainObject(body.output_config) ? body.output_config.effort : undefined,
    body.effort,
    body.reasoning_effort,
  ];
  return candidates.some((v) => typeof v === "string" && OFF_SPELLINGS.includes(v.trim().toLowerCase()));
}

// ---------------------------------------------------------------------------
// 头三套（transport.ts 平移）
// ---------------------------------------------------------------------------
async function modelHeaders(host, session, sessionId) {
  const base = await baseOf(host);
  const version = await versionOf(host);
  const language = await languageOf(host);
  const headers = {
    authorization: `Bearer ${session.token}`,
    "x-api-key": session.token,
    "anthropic-version": "2023-06-01",
    "anthropic-beta": "mid-conversation-system-2026-04-07",
    "content-type": "application/json",
    "HTTP-Referer": base,
    "user-agent": `ZCode/${version} ai-sdk/provider-utils/4.0.27 runtime/node.js/24`,
    "X-ZCode-App-Version": version,
    "X-Title": CLIENT_TITLE,
    "X-Release-Channel": "production",
    "X-Client-Language": language,
    "X-Client-Timezone": TIMEZONE,
    "X-ZCode-Agent": "glm",
    "X-Platform": CLIENT_PLATFORM,
    "X-Os-Category": CLIENT_OS_CATEGORY,
    "X-Os-Version": CLIENT_OS_VERSION,
    "x-request-id": uuidOf(host),
    "x-zcode-session-type": "main",
    "x-zcode-trace-id": uuidOf(host),
    "x-query-id": uuidOf(host),
    "x-zcode-query-source": "main_turn",
  };
  if (sessionId) headers["x-session-id"] = sessionId;
  return headers;
}
// 平台头（额度/投放）：模型头 + X-Device-Mid。
async function platformHeaders(host, session, sessionId) {
  const headers = await modelHeaders(host, session, sessionId);
  headers["X-Device-Mid"] = String(session.deviceId ?? "");
  return headers;
}
// 平台 API 头（领取/客户端配置）：另一套，不带模型归因头；验证码头由调用方给。
async function platformApiHeaders(host, session, opts = {}) {
  const base = await baseOf(host);
  const claimVersion = await claimVersionOf(host);
  const language = await languageOf(host);
  const headers = {
    authorization: `Bearer ${session.token}`,
    "content-type": "application/json",
    "HTTP-Referer": base,
    "user-agent": `ZCode/${claimVersion}`,
    "X-ZCode-App-Version": claimVersion,
    "X-Title": CLIENT_TITLE,
    "X-Release-Channel": "production",
    "X-Client-Language": language,
    "X-Client-Timezone": TIMEZONE,
    "X-Platform": CLIENT_PLATFORM,
    "X-Os-Category": CLIENT_OS_CATEGORY,
    "X-Os-Version": CLIENT_OS_VERSION,
    "x-request-id": uuidOf(host),
  };
  const deviceId = String(session.deviceId ?? "");
  if (deviceId) headers["X-Device-Mid"] = deviceId;
  const param = String(opts.captchaVerifyParam ?? "").trim();
  if (param) {
    headers["X-Aliyun-Captcha-Verify-Param"] = param;
    const region = String(opts.captchaRegion ?? "").trim();
    if (region) headers["X-Aliyun-Captcha-Verify-Region"] = region;
  }
  return headers;
}
// 投放头（marketing.ts）：平台头，版本换账单那版、加语言头。
async function marketingHeaders(host, session) {
  const headers = await platformHeaders(host, session, undefined);
  headers["X-ZCode-App-Version"] = await claimVersionOf(host);
  headers["X-Client-Language"] = await languageOf(host);
  return headers;
}

// TS zcodeBody 的平移：system 三段、thinking/output_config 按模型档位、metadata.user_id。
function buildZcodeBody(body, session, opts = {}) {
  const out = { ...body };
  out.system = zcodeSystem(body.system, toolNamesOf(body.tools));
  const entry = matchModel(String(opts.model ?? ""));
  const level = effortFor(String(opts.model ?? ""), opts.effort ?? "medium");
  if (opts.thinkingOff) {
    out.thinking = { type: "disabled" };
    delete out.output_config;
  } else if (entry?.reasoning) {
    out.thinking = { type: "enabled" };
    if (entry.efforts.length) out.output_config = { effort: level };
    else delete out.output_config;
  } else {
    out.thinking = { type: "disabled" };
    delete out.output_config;
  }
  out.metadata = {
    ...(isPlainObject(body?.metadata) ? body.metadata : {}),
    user_id: JSON.stringify({
      device_id: session.deviceId,
      account_uuid: "",
      session_id: opts.sessionId ?? "",
    }),
  };
  return out;
}

// ---------------------------------------------------------------------------
// ::code-comment 重写（rewrite.ts + rewrite-answer.ts 平移）
// ---------------------------------------------------------------------------
const TAG = "::code-comment";
const OPEN = `${TAG}{`;
const MAX_DIRECTIVE = 8192;
const MAX_GAP = 4096;
const MAX_STRAY_NAME = 32;
const RANK_IN_TITLE = /[[【]\s*P\d+\s*[\]】]/i;
const isWhitespaceText = (text) => /^[ \t\r\n]*$/.test(text);
const isSpaceChar = (c) => c === " " || c === "\t" || c === "\r" || c === "\n";
const isNameChar = (c) => /[A-Za-z0-9_-]/.test(c);

function findDirectiveIn(text, from) {
  let at = text.indexOf(TAG, from);
  while (at >= 0) {
    if (text[at + TAG.length] === "{") return at;
    at = text.indexOf(TAG, at + TAG.length);
  }
  return -1;
}
const UNFINISHED = { kind: "open" };
const UNREADABLE = { kind: "bad" };
const writtenInt = (value) => {
  if (value === undefined) return undefined;
  const text = value.trim();
  return /^\d+$/.test(text) ? Number(text) : null;
};
function placeable(attrs) {
  const start = writtenInt(attrs.get("start"));
  const end = writtenInt(attrs.get("end"));
  if (start === null || end === null) return false;
  return start === undefined || end === undefined || end >= start;
}
function readValue(text, at, ceiling, final) {
  const quote = text[at];
  let i = at;
  let value = "";
  if (quote === '"' || quote === "'") {
    i++;
    for (;;) {
      if (i >= text.length) return final ? UNREADABLE : UNFINISHED;
      if (i > ceiling) return UNREADABLE;
      const c = text[i];
      if (c === "\\") {
        if (i + 1 >= text.length) return final ? UNREADABLE : UNFINISHED;
        value += text[i + 1];
        i += 2;
        continue;
      }
      if (c === quote) {
        if (text[i + 1] === quote) {
          value += quote;
          i += 2;
          continue;
        }
        return { kind: "ok", text: value, next: i + 1 };
      }
      value += c;
      i++;
    }
  }
  for (;;) {
    if (i >= text.length) return final ? UNREADABLE : UNFINISHED;
    if (i > ceiling) return UNREADABLE;
    const c = text[i];
    if (isSpaceChar(c) || c === "}") return { kind: "ok", text: value, next: i };
    if (c === '"' || c === "'") return UNREADABLE;
    if (c === "\\") {
      if (i + 1 >= text.length) return final ? UNREADABLE : UNFINISHED;
      value += text[i + 1];
      i += 2;
      continue;
    }
    value += c;
    i++;
  }
}
function settledDirective(text, at, attrs, final) {
  let i = at;
  while (i < text.length && (text[i] === " " || text[i] === "\t")) i++;
  if (i >= text.length) {
    if (!final) return UNFINISHED;
  } else if (text[i] !== "\n" && text[i] !== "\r") {
    let nameEnd = i;
    while (nameEnd < text.length && nameEnd - i < MAX_STRAY_NAME && isNameChar(text[nameEnd])) nameEnd++;
    if (nameEnd > i) {
      let after = nameEnd;
      while (after < text.length && (text[after] === " " || text[after] === "\t")) after++;
      if (after >= text.length) {
        if (!final) return UNFINISHED;
      } else if (text[after] === "=" && nameEnd - i < MAX_STRAY_NAME) {
        return UNREADABLE;
      }
    }
  }
  if (!placeable(attrs)) return UNREADABLE;
  return { kind: "ok", attrs, end: at };
}
function parseDirective(text, from, final) {
  const attrs = new Map();
  const ceiling = from + MAX_DIRECTIVE - OPEN.length;
  let i = from;
  for (;;) {
    while (i < text.length && isSpaceChar(text[i])) i++;
    if (i >= text.length) return final ? UNREADABLE : UNFINISHED;
    if (i > ceiling) return UNREADABLE;
    if (text[i] === "}") return settledDirective(text, i + 1, attrs, final);
    let nameEnd = i;
    while (nameEnd < text.length && isNameChar(text[nameEnd])) nameEnd++;
    if (nameEnd === i) return UNREADABLE;
    if (nameEnd >= text.length) return final ? UNREADABLE : UNFINISHED;
    if (nameEnd > ceiling) return UNREADABLE;
    const key = text.slice(i, nameEnd).toLowerCase();
    i = nameEnd;
    while (i < text.length && isSpaceChar(text[i])) i++;
    if (i >= text.length) return final ? UNREADABLE : UNFINISHED;
    if (text[i] !== "=") return UNREADABLE;
    i++;
    while (i < text.length && isSpaceChar(text[i])) i++;
    if (i >= text.length) return final ? UNREADABLE : UNFINISHED;
    const value = readValue(text, i, ceiling, final);
    if (value.kind !== "ok") return value;
    attrs.set(key, value.text);
    i = value.next;
  }
}
function firstSentenceOf(text) {
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    let end = -1;
    if (c === "\n" || c === "。" || c === "！" || c === "？") end = i;
    else if (c === "." || c === "!" || c === "?") {
      const next = text[i + 1];
      if (next === undefined || isSpaceChar(next)) end = i;
    }
    if (end > 0 && text.slice(0, end).trim()) return text.slice(0, end).trim();
  }
  return text.trim();
}
function locationOf(attrs) {
  const file = (attrs.get("file") ?? "").trim();
  if (!file) return "";
  const name = file.split(/[\\/]/).filter((part) => part.length > 0).pop() ?? file;
  const lines = [writtenInt(attrs.get("start")), writtenInt(attrs.get("end"))].filter(
    (line) => typeof line === "number",
  );
  if (lines.length === 0) return name;
  const lo = Math.min(...lines);
  const hi = Math.max(...lines);
  return lo === hi ? `${name}:${lo}` : `${name}:${lo}-${hi}`;
}
function codeSpanOf(text) {
  if (!text.includes("`")) return `\`${text}\``;
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `\`\`${pad}${text}${pad}\`\``;
}
function renderComment(attrs) {
  const body = (attrs.get("body") ?? "").trim();
  const given = (attrs.get("title") ?? "").trim();
  if (!given && !body) return "";
  let title = (given || firstSentenceOf(body)).replace(/\s*\n\s*/g, " ").trim();
  const rank = (attrs.get("priority") ?? "").trim();
  if (/^[0-3]$/.test(rank) && !RANK_IN_TITLE.test(title)) title = `[P${rank}] ${title}`;
  const parts = [`> **${title}**`];
  if (body) parts.push(quoted(body));
  const ref = locationOf(attrs);
  if (ref) parts.push(`> ${codeSpanOf(ref)}`);
  return parts.join("\n>\n");
}
function rewritePlainText(text, afterBlockIn) {
  const out = [];
  let emitted = 0;
  let from = 0;
  let afterBlock = afterBlockIn;
  for (;;) {
    const at = findDirectiveIn(text, from);
    if (at < 0) break;
    const directive = parseDirective(text, at + OPEN.length, true);
    if (directive.kind !== "ok") {
      from = at + OPEN.length;
      continue;
    }
    const gap = text.slice(emitted, at);
    const joined = afterBlock && isWhitespaceText(gap) && gap.length <= MAX_GAP;
    out.push(joined ? "\n\n" : gap);
    out.push(renderComment(directive.attrs));
    emitted = directive.end;
    from = directive.end;
    afterBlock = true;
  }
  out.push(text.slice(emitted));
  return { out: out.join(""), afterBlock };
}
// 栅栏门（rewrite.ts fenceGate 平移）：只判「在不在围栏代码块里」，字节不变。
function fenceGate() {
  let pending = "";
  let fence = null;
  let phase = "indent";
  let count = 0;
  const scan = (final) => {
    const segments = [];
    let current = "";
    let currentCode = false;
    const flushCurrent = () => {
      if (current) segments.push({ text: current, code: currentCode });
      current = "";
    };
    const emit = (text, code) => {
      if (!text) return;
      if (code !== currentCode) {
        flushCurrent();
        currentCode = code;
      }
      current += text;
    };
    let i = 0;
    scanLoop: while (i < pending.length) {
      const c = pending[i];
      if (fence) {
        if (c !== "\n" && phase === "content") {
          const end = pending.indexOf("\n", i);
          emit(pending.slice(i, end < 0 ? pending.length : end), true);
          i = end < 0 ? pending.length : end;
          continue;
        }
        emit(c, true);
        i++;
        if (c === "\n") {
          if ((phase === "run" || phase === "after") && count >= fence.len) fence = null;
          phase = "indent";
          count = 0;
        } else if (phase === "indent") {
          if (c === " ") {
            count++;
            if (count > 3) phase = "content";
          } else if (c === fence.char) {
            phase = "run";
            count = 1;
          } else {
            phase = "content";
          }
        } else if (phase === "opening") {
          if (c === fence.char) {
            count++;
            fence.len = count;
          } else {
            phase = "content";
          }
        } else if (phase === "run") {
          if (c === fence.char) count++;
          else if (isSpaceChar(c)) phase = "after";
          else phase = "content";
        } else if (phase === "after" && !isSpaceChar(c)) {
          phase = "content";
        }
        continue;
      }
      if (c !== "\n" && phase === "content") {
        const end = pending.indexOf("\n", i);
        emit(pending.slice(i, end < 0 ? pending.length : end), false);
        i = end < 0 ? pending.length : end;
        continue;
      }
      if (c === "\n") {
        emit(c, false);
        i++;
        phase = "indent";
        count = 0;
        continue;
      }
      if (c === " ") {
        if (count >= 3) phase = "content";
        else count++;
        emit(c, false);
        i++;
        continue;
      }
      if (c === "`" || c === "~") {
        let end = i;
        while (end < pending.length && pending[end] === c) end++;
        const run = end - i;
        if (run < 3) {
          if (end === pending.length && !final) break scanLoop;
          emit(pending.slice(i, end), false);
          i = end;
          phase = "content";
          continue;
        }
        fence = { char: c, len: run };
        emit(pending.slice(i, end), true);
        i = end;
        phase = "opening";
        count = run;
        continue;
      }
      phase = "content";
      emit(c, false);
      i++;
    }
    flushCurrent();
    pending = pending.slice(i);
    return segments;
  };
  return {
    push: (chunk) => {
      pending += chunk;
      return scan(false);
    },
    flush: () => {
      const segments = scan(true);
      if (pending) {
        segments.push({ text: pending, code: false });
        pending = "";
      }
      return segments;
    },
  };
}
function rewriteCodeComments(text) {
  const gate = fenceGate();
  let out = "";
  let afterBlock = false;
  for (const segment of [...gate.push(text), ...gate.flush()]) {
    if (segment.code) {
      out += segment.text;
      afterBlock = false;
      continue;
    }
    const plain = rewritePlainText(segment.text, afterBlock);
    out += plain.out;
    afterBlock = plain.afterBlock;
  }
  return out;
}
function tailPrefixOf(text) {
  for (let k = Math.min(text.length, OPEN.length - 1); k > 0; k--) {
    if (text.endsWith(OPEN.slice(0, k))) return k;
  }
  return 0;
}
// 流式重写器（rewrite.ts plainRewriter 平移）：只扣可能成为指令的尾巴与未完指令。
function plainRewriterNew() {
  let pending = "";
  let inDirective = false;
  let afterBlock = false;
  const drain = (final) => {
    let out = "";
    for (;;) {
      if (inDirective) {
        const directive = parseDirective(pending, OPEN.length, final);
        if (directive.kind === "open") return out;
        if (directive.kind === "bad") {
          out += pending.slice(0, OPEN.length);
          pending = pending.slice(OPEN.length);
          inDirective = false;
          afterBlock = false;
          if (pending.length === 0) return out;
          continue;
        }
        out += renderComment(directive.attrs);
        pending = pending.slice(directive.end);
        inDirective = false;
        afterBlock = true;
        if (pending.length === 0) return out;
        continue;
      }
      const at = findDirectiveIn(pending, 0);
      if (at >= 0) {
        const gap = pending.slice(0, at);
        out += afterBlock && isWhitespaceText(gap) && gap.length <= MAX_GAP ? "\n\n" : gap;
        pending = pending.slice(at);
        inDirective = true;
        continue;
      }
      const stop = pending.length - tailPrefixOf(pending);
      const plain = pending.slice(0, stop);
      if (!final && (stop === 0 || (afterBlock && isWhitespaceText(plain)))) return out;
      if (final && stop === 0) {
        out += pending;
        pending = "";
        return out;
      }
      out += plain;
      if (!isWhitespaceText(plain)) afterBlock = false;
      pending = pending.slice(stop);
      if (pending.length === 0) return out;
    }
  };
  return {
    push: (text, code) => {
      if (code) {
        const held = pending;
        pending = "";
        inDirective = false;
        afterBlock = false;
        return held + text;
      }
      pending += text;
      return drain(false);
    },
    flush: () => drain(true),
  };
}
function codeCommentStreamNew() {
  const gate = fenceGate();
  const plain = plainRewriterNew();
  const through = (segments) => segments.map(({ text, code }) => plain.push(text, code)).join("");
  return {
    push: (chunk) => through(gate.push(chunk)),
    flush: () => through(gate.flush()) + plain.flush(),
  };
}
// 整包答复重写（rewrite-answer.ts rewriteAnswerBody 平移）：只动 text 块。
function rewriteAnswerBody(json) {
  const content = json?.content;
  if (!Array.isArray(content)) return json;
  let changed = false;
  const blocks = content.map((block) => {
    const item = block;
    if (!isPlainObject(item) || item.type !== "text" || typeof item.text !== "string") return block;
    const text = rewriteCodeComments(item.text);
    if (text === item.text) return block;
    changed = true;
    return { ...item, text };
  });
  return changed ? { ...json, content: blocks } : json;
}

// ---------------------------------------------------------------------------
// Anthropic 帧 → ir 事件译法（forwardStream 与 forward 共用；与 minimax 插件同口径）
// text_delta 先过 code-comment 流式重写器（rewrite-answer.ts 的流式面）：
// held 尾巴必须在该块 content_block_stop 之前以 text_delta 形式出（顺序同 TS）。
// ---------------------------------------------------------------------------
function decodeAnthropicUsage(u) {
  const o = isPlainObject(u) ? u : {};
  const usage = {
    Input: num(o.input_tokens),
    Output: num(o.output_tokens),
    CacheRead: num(o.cache_read_input_tokens),
    CacheWrite: num(o.cache_creation_input_tokens),
    InputExcludesCache: true,
  };
  if (isPlainObject(o.cache_creation)) {
    usage.CacheWrite1h = num(o.cache_creation.ephemeral_1h_input_tokens);
    if (usage.CacheWrite === 0) {
      usage.CacheWrite = num(o.cache_creation.ephemeral_5m_input_tokens) + usage.CacheWrite1h;
    }
  }
  return usage;
}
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
  return { blocks: new Map(), usageSent: false, rewriter: codeCommentStreamNew(), textIndex: -1 };
}
// 业务码 peek（transport.ts businessFailure）：200 答复的 JSON 对象里 code 非 0 就是拒绝。
// 返回 {code, message} 或 null。流式面只对完整 JSON 对象帧认（偏离条11）。
function businessFailureOf(frameText) {
  const trimmed = String(frameText ?? "").trim();
  if (!trimmed.startsWith("{")) return null;
  const body = parseJson(trimmed);
  if (!isPlainObject(body)) return null;
  // 正常 Anthropic 帧不带顶层 code/message 信封；带了且非 0 才是业务拒绝。
  if (!("code" in body)) return null;
  const code = Number(body?.code);
  if (!Number.isFinite(code) || code === 0) return null;
  return { code, message: String(body?.msg ?? body?.message ?? "上游报了业务错误") };
}
function businessEvents(failure) {
  if (failure.code === 1005) {
    return { Text: `ZCode 的套餐额度用尽了：${failure.message.slice(0, 300)}`, Code: "1005", Status: 402 };
  }
  return { Text: `ZCode 上游报了错误（${failure.code}）：${failure.message.slice(0, 300)}`, Code: String(failure.code), Status: 502 };
}
function flushHeldBlock(state, emit) {
  const held = state.rewriter.flush();
  if (held && state.textIndex >= 0) emit({ Kind: K.Text, Text: held });
}

function translateFrame(host, state, frameText, emit) {
  const payload = String(frameText ?? "").trim();
  if (!payload || payload === "[DONE]") return;
  const m = parseJson(payload);
  if (!isPlainObject(m)) {
    host?.log?.warn?.(`[zcode] 上游帧不是 JSON 对象，跳过：${payload.slice(0, 80)}`);
    return;
  }
  const typ = strField(m, "type");
  // 业务拒绝帧（200 内错误信封）：正常 Anthropic 帧无顶层 code。
  if (!typ && "code" in m) {
    // 业务拒绝帧前先把 held 尾巴出掉，再走业务拒绝面（同 content_block_stop 三触发口径）。
    flushHeldBlock(state, emit);
    const failure = businessFailureOf(payload);
    if (failure) {
      host?.log?.warn?.(`[zcode] 上游业务拒绝帧 code=${failure.code}：${payload.slice(0, 80)}`);
      const ev = businessEvents(failure);
      emit({ Kind: K.Error, Text: ev.Text, Code: ev.Code, Status: ev.Status });
    }
    return;
  }
  switch (typ) {
    case "message_start": {
      const msg = isPlainObject(m.message) ? m.message : {};
      emit({ Kind: K.Start, MsgID: strField(msg, "id"), Model: strField(msg, "model") });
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
          block.type = "server_tool_use";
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
        state.textIndex = idx;
        const rewritten = state.rewriter.push(strField(delta, "text"));
        if (rewritten) emit({ Kind: K.Text, Text: rewritten });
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
      // held 尾巴先于 stop 出（rewrite-answer.ts flushHeld 顺序）。
      flushHeldBlock(state, emit);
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
      flushHeldBlock(state, emit);
      emit({ Kind: K.Stop, Stop: anthropicStopOf(verbatim, hasToolUse), AnthropicStop: verbatim });
      if (isPlainObject(m.usage) && !state.usageSent) {
        emit({ Kind: K.Usage, Usage: decodeAnthropicUsage(m.usage) });
        state.usageSent = true;
      }
      break;
    }
    case "message_stop":
      flushHeldBlock(state, emit);
      break;
    case "ping":
      break; // 上游心跳：静默（KAlive 由宿主管道产）
    case "error": {
      flushHeldBlock(state, emit);
      emit({ Kind: K.Error, Text: responsesErrorText(m.error), Code: responsesErrorCode(m.error) });
      break;
    }
    default:
      break;
  }
}
// 非流式整包（Anthropic message JSON）→ 事件序列；先过整包重写再译（rewriteAnswerBody）。
function translateJsonMessage(host, state, message, emit) {
  if (!isPlainObject(message)) {
    emit({ Kind: K.Error, Text: "上游答复不是 JSON 对象", Code: "api_error" });
    return;
  }
  const body = rewriteAnswerBody(message);
  if (strField(body, "id") || strField(body, "model")) {
    emit({ Kind: K.Start, MsgID: strField(body, "id"), Model: strField(body, "model") });
  }
  const content = Array.isArray(body.content) ? body.content : [];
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
  const verbatim = strField(body, "stop_reason");
  const hasToolUse = [...state.blocks.values()].some((b) => b.type === "tool_use");
  emit({ Kind: K.Stop, Stop: anthropicStopOf(verbatim, hasToolUse), AnthropicStop: verbatim });
  if (isPlainObject(body.usage)) {
    emit({ Kind: K.Usage, Usage: decodeAnthropicUsage(body.usage) });
    state.usageSent = true;
  }
}

// forwardStream(req, frame, emit)：宿主逐帧喂同一 req。
const streamStates = new WeakMap();
let fallbackStreamState = null;
function streamStateFor(req) {
  if (req && typeof req === "object") {
    let state = streamStates.get(req);
    if (!state) {
      state = newStreamState();
      streamStates.set(req, state);
    }
    return state;
  }
  if (!fallbackStreamState) fallbackStreamState = newStreamState();
  return fallbackStreamState;
}
export function forwardStream(req, frame, emit) {
  const host = currentHost();
  const emitFn = typeof emit === "function" ? emit : host?.stream?.emit;
  if (typeof emitFn !== "function") throw new ZcodeError("forwardStream 缺 emit 面", "config", 500);
  translateFrame(host, streamStateFor(req), frame, emitFn);
}
// 流结束收尾面（宿主 CallStream 约定，见 go/internal/pluginrt/strm.go）：
// 上游 body 读完 EOF 时宿主若插件导出了 onStreamEnd，就调 onStreamEnd(req, emit)
// 把该流的 held 尾巴补出（对齐 rewrite-answer.ts finish 的 emit 后 flush）。
// 约定签名与 forwardStream 同形：req 定位流状态、emit 为本流 emit 面。
export function onStreamEnd(req, emit) {
  const host = currentHost();
  const emitFn = typeof emit === "function" ? emit : host?.stream?.emit;
  if (typeof emitFn !== "function") throw new ZcodeError("onStreamEnd 缺 emit 面", "config", 500);
  flushHeldBlock(streamStateFor(req), emitFn);
}
// 测试专用，生产插件面不得依赖：以全新状态译一帧（宿主桩与离线对照用，不在热路径）。
export function __translateFrame(frameText, emit) {
  translateFrame(currentHost(), newStreamState(), frameText, emit);
}

// ---------------------------------------------------------------------------
// 上游请求组装（deliver.ts + transport.ts 的平移）
// ---------------------------------------------------------------------------
// deliver.ts 组 Anthropic 目标面：model 转小写发上游（对外 id 不变）、stream 透传、
// max_tokens（非 anthropic 客户端且没给时用目录默认值；anthropic 直通不查目录）。
function accountIdOfReq(req) {
  return String(
    req?.accountId ?? req?.account?.id ?? req?.accountRef?.id ?? req?.accountRef?.accountId ?? "zcode",
  );
}
// 上游 session id 的确定性派生（偏离条2）：已对形状原样；裸 hex 补前缀；其余 sha256 或随机。
async function upstreamSessionIdOf(host, clientSessionId) {
  const client = String(clientSessionId ?? "").trim();
  if (!client) return "";
  const key = `zcode\n${client}`;
  const cached = sessionMapCache.get(key);
  if (cached) return cached;
  let created;
  if (/^session_[0-9a-f]{32}$/.test(client)) {
    created = client;
  } else {
    const hex = client.replace(/-/g, "").toLowerCase();
    if (/^[0-9a-f]{32}$/.test(hex)) {
      created = `session_${hex}`;
    } else {
      const digest = await sha256HexOf(host, client);
      created = digest ? `session_${digest.slice(0, 32)}` : `session_${uuidOf(host).replace(/-/g, "").slice(0, 32)}`;
    }
  }
  if (sessionMapCache.size >= 1000) {
    const oldest = sessionMapCache.keys().next();
    if (!oldest.done) sessionMapCache.delete(oldest.value);
  }
  sessionMapCache.set(key, created);
  return created;
}
const sessionMapCache = new Map();

// deliver 的 rejection 翻译（transport.ts 非 2xx 面）：上游原文进 Text（截断 300，偏离条10）。
function rejectionOf(status, headers, text) {
  const retry = retryAfterMsOf(headers, text);
  return {
    status,
    message: String(text ?? "").slice(0, 300),
    retryAfterMs: retry,
    businessCode: null,
    bodyText: String(text ?? ""),
  };
}
function classificationOf(status) {
  if (status === 401) return "authentication_error";
  if (status === 403) return "permission_error";
  if (status === 404) return "not_found_error";
  if (status === 400) return "invalid_request_error";
  if (status === 429) return "rate_limit_error";
  return "api_error";
}

// forward(req, emit)：整请求级交付（纯数据面）。
// req: {model, upstreamModel?, dialect?, stream, messages/inputItems, tools?, effort?,
//       accountId/accountRef, clientSessionId?, body?（已是 anthropic 目标面时透传基底）}
// 行为：组体 → 读会话令牌 → 发上游 → 译响应事件经 emit；401 抛错（JWT 无刷新通道，只能重登）；
// 其余平台拒绝/200 内业务码不抛、译成 KError 事件并在返回值里留痕。
// 返回 {status, upstreamMaxTokens, upstreamError?}。
export async function forward(req, emit) {
  const host = currentHost();
  if (!host?.http?.fetch) throw new ZcodeError("宿主未提供 host.http.fetch，无法转发", "config", 500);
  const emitFn = typeof emit === "function" ? emit : null;
  const accountId = accountIdOfReq(req);
  const session = await loadSession(host, accountId);
  if (!session) throw new ZcodeError(loginHintText(accountId), "auth", 401);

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
      body.messages = req?.inputItems ?? req?.items ?? req?.input ?? [];
    }
    if (req?.max_tokens !== undefined) body.max_tokens = req.max_tokens;
    else if (req?.maxTokens !== undefined) body.max_tokens = req.maxTokens;
    else if (req?.max_output_tokens !== undefined) body.max_tokens = req.max_output_tokens;
  }
  // deliver.ts：客户端方言非 anthropic（枢轴要补默认上限）时查目录；anthropic 直通不查。
  let upstreamMaxTokens = null;
  if (typeof body.max_tokens === "number") {
    upstreamMaxTokens = body.max_tokens;
  } else if (req?.dialect !== "anthropic") {
    upstreamMaxTokens = maxOutputOf(model);
    if (upstreamMaxTokens > 0) body.max_tokens = upstreamMaxTokens;
  }
  // 发上游的模型名转小写（deliver.ts:32；发 GLM-5.3 回 405/3012）。
  body.model = model.toLowerCase();
  body.stream = Boolean(req?.stream);
  const sessionId = await upstreamSessionIdOf(host, req?.clientSessionId ?? "");
  const effort = req?.effort !== undefined ? req?.effort : effortOfReq(body);
  const thinkingOff =
    asksThinkingOff(body) ||
    ["off", "disabled", "none"].includes(String(effort ?? "").trim().toLowerCase());
  const finalBody = buildZcodeBody(body, session, { effort, model: body.model, sessionId, thinkingOff });

  const headers = await modelHeaders(host, session, sessionId);
  headers.accept = body.stream ? "text/event-stream" : "application/json";
  const url = await messagesUrlOf(host);
  const res = await host.http.fetch(url, { method: "POST", headers, body: JSON.stringify(finalBody) });
  const status = respStatus(res);
  const text = respText(res);
  if (status === 401) {
    host.log?.warn?.(`[zcode] 上游 401 model=${body.model}：${text.slice(0, 500)}`);
    throw new ZcodeError(reloginHintText(), "auth", 401);
  }
  if (!respOk(res)) {
    const rejection = rejectionOf(status, res.headers, text);
    host.log?.warn?.(`[zcode] 上游 ${status} model=${body.model}：${text.slice(0, 500)}`);
    if (emitFn) {
      emitFn({
        Kind: K.Error,
        Text: rejection.message,
        Code: String(status),
        Status: status,
      });
    }
    return { status, upstreamMaxTokens, upstreamError: rejection };
  }
  // 200 内业务码（transport.ts peekBusinessFailure 的整包面）。
  const failure = body.stream ? null : businessFailureOf(text);
  if (failure) {
    host.log?.warn?.(`[zcode] 上游 200 业务错误 model=${body.model} code=${failure.code}：${failure.message.slice(0, 500)}`);
    const ev = businessEvents(failure);
    if (emitFn) emitFn({ Kind: K.Error, Text: ev.Text, Code: ev.Code, Status: ev.Status });
    return {
      status,
      upstreamMaxTokens,
      upstreamError: { status: ev.Status, message: ev.Text, businessCode: failure.code, retryAfterMs: null, bodyText: text },
    };
  }
  if (emitFn) {
    const state = newStreamState();
    if (body.stream) {
      for (const line of text.split(/\r?\n/)) {
        const frame = line.startsWith("data:") ? line.slice(5).replace(/^ /, "") : line.startsWith("event:") ? "" : line;
        if (frame) translateFrame(host, state, frame, emitFn);
      }
      // 整包面收尾（rewrite-answer.ts finish 语义）：逐行喂完后把 held 尾巴补出再返回。
      flushHeldBlock(state, emitFn);
    } else {
      translateJsonMessage(host, state, parseJson(text), emitFn);
    }
  }
  return { status, upstreamMaxTokens };
}

// ---------------------------------------------------------------------------
// 模型目录（models.ts zcodeCatalogModels 的平移，§3 models 面）
// ---------------------------------------------------------------------------
// 模型目录（无状态 catalogRefresh：每次按该账号额度桶权益集过滤，不落模块缓存）
// ---------------------------------------------------------------------------
export async function catalogRefresh(accountRef, opts) {
  const host = currentHost();
  void opts;
  const accountId = String(accountRef?.accountId ?? accountRef?.id ?? "zcode");
  let caps = [];
  if (host) {
    const quota = await fetchQuota(host, accountId);
    if (quota.state === "ok" && Array.isArray(quota.value?.buckets)) {
      caps = quota.value.buckets.flatMap((b) => b.capabilities ?? []);
    }
  }
  return modelsWithCaps(caps).map((m) => ({
    id: m.id,
    displayName: m.displayName,
    reasoning: m.reasoning,
    toolCall: m.toolCall,
    contextWindow: m.context,
    maxOutputTokens: m.output,
    ...(m.efforts.length ? { effortOptions: [...m.efforts] } : {}),
    modalitiesInput: ["text"],
    modalitiesOutput: ["text"],
  }));
}

// ---------------------------------------------------------------------------
// 额度（credits.ts 平移）：四态结论 + 桶/计划解析
// ---------------------------------------------------------------------------
function isoFromSeconds(value) {
  const seconds = num(value);
  if (!seconds) return null;
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}
async function fetchQuota(host, accountId) {
  const session = await loadSession(host, accountId);
  if (!session) return vendorMissing(host);
  const base = await baseOf(host);
  const version = await versionOf(host);
  const headers = await platformHeaders(host, session, undefined);
  headers.accept = "application/json";
  let r;
  try {
    r = await host.http.fetch(`${base}${BALANCE_PATH}?app_version=${encodeURIComponent(version)}`, { headers });
  } catch (e) {
    return vendorFailed(host, `问不到额度：${e instanceof Error ? e.message : String(e)}`);
  }
  const status = respStatus(r);
  if (status === 401 || status === 403) {
    return vendorUnauthorized(host, `上游拒绝了这把令牌（HTTP ${status}）`);
  }
  if (!respOk(r)) return vendorFailed(host, `上游答了 HTTP ${status}`);
  const body = parseJson(respText(r));
  if (!body) return vendorFailed(host, "上游的答复不是 JSON");
  if (body?.code !== 0) {
    return vendorFailed(host, `上游报了业务错误 ${body?.code ?? "?"}：${String(body?.msg ?? "")}`);
  }
  try {
    const data = body?.data ?? {};
    const buckets = (Array.isArray(data.balances) ? data.balances : []).map((row) => ({
      showName: String(row?.show_name ?? ""),
      meter: String(row?.meter ?? ""),
      unitType: String(row?.unit_type ?? ""),
      capabilities: (Array.isArray(row?.capabilities) ? row.capabilities : []).map((c) => String(c)),
      total: num(row?.total_units),
      used: num(row?.used_units),
      remaining: num(row?.remaining_units ?? row?.available_units),
      periodStart: isoFromSeconds(row?.period_start),
      periodEnd: isoFromSeconds(row?.period_end),
      expiresAt: isoFromSeconds(row?.expires_at),
    }));
    const plans = (Array.isArray(data.plans) ? data.plans : []).map((row) => ({
      userPlanId: String(row?.user_plan_id ?? ""),
      planId: String(row?.plan_id ?? ""),
      name: String(row?.name ?? ""),
      status: String(row?.status ?? ""),
      startsAt: isoFromSeconds(row?.starts_at),
      endsAt: isoFromSeconds(row?.ends_at),
      entitlements: (Array.isArray(row?.entitlements) ? row.entitlements : []).map((e) => ({
        entitlementId: String(e?.entitlement_id ?? ""),
        showName: String(e?.show_name ?? ""),
        capabilities: (Array.isArray(e?.capabilities) ? e?.capabilities : []).map((c) => String(c)),
        grantUnits: num(e?.grant_units),
        period: String(e?.period ?? ""),
        effectiveAt: isoFromSeconds(e?.effective_at),
      })),
    }));
    const rawServerTime = data?.server_time;
    const serverTime = isoFromSeconds(rawServerTime) ?? (typeof rawServerTime === "string" && rawServerTime ? rawServerTime : null);
    return vendorOk(host, { buckets, plans, serverTime });
  } catch (e) {
    return vendorFailed(host, `读额度失败：${e instanceof Error ? e.message : String(e)}`);
  }
}
// credits.ts zcodeQuota 的 5 分钟缓存（模块级，偏离条6）。
const quotaCache = new Map();
async function quotaOnce(host, accountId, maxAgeMs = QUOTA_CACHE_MS) {
  const cached = quotaCache.get(accountId);
  if (cached && nowOf(host) - cached.at < maxAgeMs) return cached.probe;
  const probe = await fetchQuota(host, accountId);
  quotaCache.set(accountId, { at: nowOf(host), probe });
  return probe;
}

// ---------------------------------------------------------------------------
// health 钩子（TS health.ts 的平移）：一轮两格——quota 结论 + claim 结论。
// 快照读写与 pending 并入归宿主（偏离条6）；claim 格从 host.store 的结论键读。
// ---------------------------------------------------------------------------
async function loadClaimSnapshot(host, accountId) {
  const raw = await storeGet(host, claimKey(accountId));
  if (!raw || typeof raw !== "object") return null;
  return raw;
}
function makeProbe(state, message, extra = {}) {
  return { state, views: extra.views ?? [], recoverAt: extra.recoverAt ?? null, message };
}

// 领到了、但还没生效的计划（status active + 权益生效时刻全在未来，取最早）。
function zcodePendingPlanOf(plans, nowMs) {
  if (!Array.isArray(plans)) return null;
  let best = null;
  for (const plan of plans) {
    if (String(plan?.status ?? "").toLowerCase() !== "active") continue;
    const times = (plan.entitlements ?? [])
      .map((e) => (e?.effectiveAt ? Date.parse(String(e.effectiveAt)) : NaN))
      .filter((t) => Number.isFinite(t));
    if (!times.length) continue;
    if (times.some((t) => t <= nowMs)) continue;
    const at = Math.min(...times);
    if (!best || at < best.effectiveAtMs) {
      best = {
        name: String(plan.name ?? ""),
        effectiveAtMs: at,
        grantUnits: (plan.entitlements ?? []).reduce((sum, e) => sum + num(e?.grantUnits), 0),
      };
    }
  }
  return best;
}

// 领取那一格的话（claim 值只进 note 不进数字）。
function zcodeClaimNoteOf(claim) {
  if (!claim || typeof claim !== "object") return "";
  const message = String(claim.message ?? "");
  switch (claim.state) {
    case "claimed": {
      const name = String(claim.planName ?? "");
      const at = String(claim.effectiveAt ?? "");
      const what = name ? `「${name}」` : "";
      const when = at ? `（${at} 生效）` : "";
      return `领取：已领到${what}${when}`;
    }
    case "already":
      return `领取：已领过${message ? `（${message}）` : ""}`;
    case "none":
      return `领取：此刻没有可领的${message ? `（${message}）` : ""}`;
    case "captcha":
      return `领取：${message || "可领，但需在官方客户端点一次领取"}`;
    case "missing_device":
      return `领取：问不了投放（这个账号没有设备标识）${message ? `（${message}）` : ""}`;
    case "unauthorized":
      return `领取：上游拒绝了这把凭据${message ? `（${message}）` : ""}`;
    case "failed":
      return `领取：没领成${message ? `（${message}）` : ""}`;
    default:
      return "";
  }
}

// quotaProbe 钩子（TS kind.ts zcodeQuotas/outOfCredits/recoverAt 的平移，统一形状 §3.1）。
// health 退役：老 health 导出删除，额度面走 quotaProbe。
// health 钩子（TS health.ts 的平移）：一轮两格——quota 结论 + claim 结论。
export async function health(accountRef) {
  const host = currentHost();
  const accountId = String(accountRef?.accountId ?? accountRef?.id ?? "zcode");
  const missingCell = () => ({ quota: vendorMissing(host ?? { now: () => Date.now() }), claim: null });
  if (!host) return missingCell();
  try {
    const quota = await quotaOnce(host, accountId);
    const claim = await loadClaimSnapshot(host, accountId);
    return { quota, claim };
  } catch (e) {
    try {
      host.log?.warn?.(`[zcode] health ${accountId}: ${e instanceof Error ? e.message : String(e)}`);
    } catch {}
    return missingCell();
  }
}

export async function quotaProbe(accountRef) {
  const host = currentHost();
  const accountId = String(accountRef?.accountId ?? accountRef?.id ?? "zcode");
  if (!host) return makeProbe("unknown", "宿主未绑定 host，无法查询 ZCode 额度");
  try {
    const quota = await quotaOnce(host, accountId);
    if (quota.state === "missing") return makeProbe("missing", "");
    if (quota.state === "unauthorized") return makeProbe("unauthorized", quota.message);
    if (quota.state === "failed") return makeProbe("unknown", `未能查询 ZCode 额度：${quota.message}`);
    const value = quota.value;
    const buckets = Array.isArray(value?.buckets) ? value.buckets : [];
    const nowMs = nowOf(host);
    if (!buckets.length) {
      const pending = zcodePendingPlanOf(value?.plans, nowMs);
      if (pending) {
        return makeProbe("no_quota", `已领到「${pending.name}」，${new Date(pending.effectiveAtMs).toISOString()} 生效（${pending.grantUnits} token）`, {
          recoverAt: pending.effectiveAtMs,
        });
      }
      const claim = await loadClaimSnapshot(host, accountId);
      const claimNote = zcodeClaimNoteOf(claim);
      return makeProbe("no_quota", `套餐额度已用完（平台没有返回额度桶）${claimNote ? `；${claimNote}` : ""}`);
    }
    const lots = buckets.map((b, i) => ({
      id: `zcode-bucket-${i}`,
      sourceLabel: b.showName || "额度桶",
      remaining: num(b.remaining),
      expiresAt: b.expiresAt ? Date.parse(String(b.expiresAt)) : 0,
      status: "有效",
    }));
    const balance = {
      available: buckets.reduce((sum, b) => sum + num(b.remaining), 0),
      total: buckets.reduce((sum, b) => sum + num(b.total), 0),
      used: buckets.reduce((sum, b) => sum + num(b.used), 0),
      unit: "token",
      lots,
      nextExpiryAt: lots.map((l) => l.expiresAt).filter((at) => at > 0).sort((a, b) => a - b)[0] ?? 0,
      expiring: lots.filter((l) => l.expiresAt > 0).reduce((sum, l) => sum + l.remaining, 0),
      note: "Start Plan 的额度桶",
    };
    return makeProbe("ok", "", { views: [{ balance }] });
  } catch (e) {
    try {
      host.log?.warn?.(`[zcode] quotaProbe ${accountId}: ${e instanceof Error ? e.message : String(e)}`);
    } catch {}
    return makeProbe("unknown", `查询 ZCode 额度时抛出异常：${e instanceof Error ? e.message : String(e)}`);
  }
}

// credential 钩子（TS credential.ts 的平移：JWT 无刷新通道，refresh 只如实报）。
export const credential = {
  async test(accountRef) {
    const host = currentHost();
    if (!host) throw new ZcodeError("宿主未绑定 host，无法读取会话", "config", 500);
    const accountId = String(accountRef?.accountId ?? accountRef?.id ?? "zcode");
    const raw = await storeGet(host, sessionKey(accountId));
    const session = hasToken(raw) ? raw : null;
    const state = sessionStatusOf(host, session).status;
    if (state === "authenticated") return { ok: true, message: "可用" };
    if (state === "expired") return { ok: false, message: "令牌已过期，需要重新登录" };
    return { ok: false, message: "未登录 ZCode" };
  },
  async refresh() {
    return { ok: false, message: "ZCode 的令牌没有刷新通道，过期后需要重新登录", generation: 0 };
  },
};

// ---------------------------------------------------------------------------
// 投放（marketing.ts 平移）
// ---------------------------------------------------------------------------
let touchSeq = 0;
function nextTouchSeq() {
  return touchSeq++;
}
function isoOfSeconds2(value) {
  return isoFromSeconds(value);
}
function parseTouchDeliveries(deliveries) {
  const offers = [];
  let invalid = 0;
  const rows = Array.isArray(deliveries) ? deliveries : [];
  for (const row of rows) {
    const delivery = row;
    if (!delivery || typeof delivery !== "object") {
      invalid++;
      continue;
    }
    if (String(delivery.resource_position ?? "") !== "banner") continue;
    const banner = delivery.banner;
    const buttons = Array.isArray(banner?.buttons) ? banner.buttons : [];
    let action = null;
    for (const button of buttons) {
      const candidate = button?.action;
      if (candidate && typeof candidate === "object" && String(candidate.type) === "claim_zcode_plan") {
        action = candidate;
        break;
      }
    }
    if (!action) continue;
    const args = isPlainObject(action.args) ? action.args : {};
    const planId = String(args.plan_id ?? "").trim();
    if (!planId) {
      invalid++;
      continue;
    }
    const background = banner?.background;
    const bgArgs = isPlainObject(background?.args) ? background.args : {};
    const plan = isPlainObject(bgArgs.zcode_plan) ? bgArgs.zcode_plan : {};
    const entitlements = Array.isArray(plan.entitlements) ? plan.entitlements : [];
    const effectiveTimes = entitlements
      .map((e) => isoOfSeconds2(e?.effective_at))
      .filter((t) => Boolean(t));
    let effectiveAt = null;
    for (const t of effectiveTimes) {
      if (effectiveAt === null || t < effectiveAt) effectiveAt = t;
    }
    offers.push({
      campaignId: String(delivery.campaign_id ?? ""),
      planId,
      name: plan.name ? String(plan.name) : null,
      priority: Number(delivery.priority ?? 0) || 0,
      startsAt: isoOfSeconds2(plan.starts_at),
      endsAt: isoOfSeconds2(plan.ends_at),
      grantUnits: entitlements
        .map((e) => Number(e?.grant_units ?? 0))
        .filter((n) => Number.isFinite(n) && n > 0),
      effectiveAt,
    });
  }
  return { offers, invalid };
}
async function fetchTouch(host, accountId) {
  const session = await loadSession(host, accountId);
  if (!session) return { state: "missing", at: nowOf(host) };
  const deviceId = String(session.deviceId ?? "").trim();
  if (!deviceId) {
    return {
      state: "missing_device",
      at: nowOf(host),
      message: "会话里没有设备标识（X-Device-Mid），发不了投放请求",
    };
  }
  const base = await baseOf(host);
  const headers = await marketingHeaders(host, session);
  headers.accept = "application/json";
  let r;
  try {
    r = await host.http.fetch(`${base}${TOUCH_PATH}?seq=${nextTouchSeq()}`, { headers });
  } catch (e) {
    return { state: "failed", at: nowOf(host), message: `问不到投放：${e instanceof Error ? e.message : String(e)}` };
  }
  const status = respStatus(r);
  if (status === 401 || status === 403) {
    return { state: "unauthorized", at: nowOf(host), message: `上游拒绝了这把令牌（HTTP ${status}）` };
  }
  if (!respOk(r)) return { state: "failed", at: nowOf(host), message: `上游答了 HTTP ${status}` };
  const body = parseJson(respText(r));
  if (!body) return { state: "failed", at: nowOf(host), message: "上游的答复不是 JSON" };
  if (body?.code !== 0) {
    return { state: "failed", at: nowOf(host), message: `上游报了业务错误 ${body?.code ?? "?"}：${String(body?.msg ?? "")}` };
  }
  const parsed = parseTouchDeliveries(body?.data?.deliveries);
  return { state: "ok", at: nowOf(host), offers: parsed.offers, invalid: parsed.invalid };
}
const offerKeyOf = (offer) => `${offer.campaignId}|${offer.planId}`;

// ---------------------------------------------------------------------------
// 领取那一下（claim.ts 平移）
// ---------------------------------------------------------------------------
function isoOfClaim(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value === 0) return null;
    return new Date(value * 1000).toISOString();
  }
  const raw = String(value);
  if (/^-?\d+$/.test(raw)) {
    const seconds = Number(raw);
    if (!Number.isFinite(seconds) || seconds === 0) return null;
    return new Date(seconds * 1000).toISOString();
  }
  const at = Date.parse(raw);
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}
function claimEntitlementsOf(rows) {
  return (Array.isArray(rows) ? rows : []).map((row) => ({
    entitlementId: String(row?.entitlement_id ?? ""),
    showName: String(row?.show_name ?? ""),
    meter: String(row?.meter ?? ""),
    unitType: String(row?.unit_type ?? ""),
    capabilities: (Array.isArray(row?.capabilities) ? row.capabilities : []).map((c) => String(c)),
    grantUnits: num(row?.grant_units),
    period: String(row?.period ?? ""),
    priority: num(row?.priority),
    effectiveAt: isoOfClaim(row?.effective_at),
  }));
}
function shortPlanId(planId) {
  const id = String(planId ?? "");
  return id.length > 8 ? `${id.slice(0, 8)}…` : id;
}
function describeClaimedPlan(name, planId) {
  const label = String(name ?? "").trim() || shortPlanId(planId);
  return `claim ${label}(${shortPlanId(planId)})`;
}
function logClaimAttempt(host, fields) {
  let offers;
  if (fields.offers === null) offers = "unknown";
  else if (fields.offers === 0) offers = "0（没有可领）";
  else offers = String(fields.offers);
  const parts = [
    `[ZCODE] claim account=${fields.accountId} platform=${fields.platformId}`,
    `offers=${offers}`,
    `action=${fields.action}`,
    `state=${fields.state}`,
  ];
  if (fields.planId) parts.push(`plan=${fields.planId}`);
  if (fields.campaignId) parts.push(`campaign=${fields.campaignId}`);
  if (fields.code !== undefined && fields.code !== null) parts.push(`code=${fields.code}`);
  const message = String(fields.message ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
  if (message) parts.push(`msg=「${message}」`);
  const effective = fields.effectiveAt ? String(fields.effectiveAt) : "";
  if (effective) parts.push(`effective=${effective}`);
  const line = parts.join(" ");
  if (fields.state === "failed") host?.log?.warn?.(line);
  else host?.log?.info?.(line);
}
async function claimPlan(host, accountId, planId, options = {}) {
  const session = await loadSession(host, accountId);
  if (!session) return { state: "missing", at: nowOf(host) };
  const base = await baseOf(host);
  const headers = await platformApiHeaders(host, session, {
    captchaVerifyParam: options.captchaVerifyParam,
    captchaRegion: options.captchaRegion,
  });
  let r;
  try {
    r = await host.http.fetch(`${base}${CLAIM_PATH}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ plan_id: planId }),
    });
  } catch (e) {
    return { state: "failed", at: nowOf(host), code: null, message: `领不到：${e instanceof Error ? e.message : String(e)}` };
  }
  const status = respStatus(r);
  if (status === 401 || status === 403) {
    return { state: "unauthorized", at: nowOf(host), message: `上游拒绝了这把令牌（HTTP ${status}）` };
  }
  if (!respOk(r)) {
    return { state: "failed", at: nowOf(host), code: null, message: `上游答了 HTTP ${status}` };
  }
  const body = parseJson(respText(r));
  if (!body) return { state: "failed", at: nowOf(host), code: null, message: "上游的答复不是 JSON" };
  const code = Number.isFinite(Number(body?.code)) ? Number(body?.code) : null;
  if (code === 0) {
    const plan = body?.data?.plan;
    if (!plan) return { state: "failed", at: nowOf(host), code, message: "上游说成功但没给计划" };
    return {
      state: "claimed",
      at: nowOf(host),
      plan: {
        planId: String(plan?.plan_id ?? planId),
        userPlanId: String(plan?.user_plan_id ?? ""),
        status: String(plan?.status ?? ""),
        startsAt: isoOfClaim(plan?.starts_at),
        endsAt: isoOfClaim(plan?.ends_at),
        entitlements: claimEntitlementsOf(plan?.entitlements),
      },
    };
  }
  const message = String(body?.data?.message ?? body?.msg ?? "");
  // 验证码先判：文案兜底是为「上游换了码」准备的，先判终态会把这条说成「已领过」。
  if ((code !== null && code === CAPTCHA_CODE) || message.includes(CAPTCHA_TEXT)) {
    return { state: "captcha", at: nowOf(host), code: code ?? CAPTCHA_CODE, message };
  }
  if (code !== null && CLAIM_TERMINAL_CODES.has(code)) {
    return { state: "already", at: nowOf(host), code, message };
  }
  return { state: "failed", at: nowOf(host), code, message };
}

// ---------------------------------------------------------------------------
// 定时领取一轮（auto-claim.ts 平移；枚举归宿主，见偏离条7）
// claim 结论存 host.store（偏离条6）：合并 claimedKeys 时不抹掉旧记忆（同 TS record）。
// ---------------------------------------------------------------------------
async function recordClaim(host, accountId, snapshot) {
  const previous = await loadClaimSnapshot(host, accountId);
  const claimed = [...new Set([...(previous?.claimedKeys ?? []), ...(snapshot.claimedKeys ?? [])])];
  const merged = claimed.length ? { ...snapshot, claimedKeys: claimed } : snapshot;
  await storeSet(host, claimKey(accountId), merged);
  return merged;
}
function claimedKeysOf(claim) {
  return Array.isArray(claim?.claimedKeys) ? claim.claimedKeys : [];
}
function pickOffer(offers) {
  if (!offers.length) return null;
  let best = offers[0];
  for (const offer of offers) {
    if (num(offer?.priority) > num(best?.priority)) best = offer;
  }
  return best;
}
function labelOfferOf(offers) {
  let best = null;
  for (const offer of offers) {
    if (!offer.name) continue;
    if (!best || num(offer.priority) < num(best.priority)) best = offer;
  }
  return best;
}
function offerFactsOf(offers) {
  const best = labelOfferOf(offers);
  return {
    offers: offers.length,
    offerName: best?.name ?? undefined,
    offerPriority: best ? num(best.priority) : undefined,
  };
}
function effectiveAtOfEntitlements(entitlements) {
  const times = (entitlements ?? [])
    .map((e) => (e?.effectiveAt ? Date.parse(String(e.effectiveAt)) : NaN))
    .filter((t) => Number.isFinite(t));
  if (!times.length) return undefined;
  return new Date(Math.min(...times)).toISOString();
}
async function claimOnce(host, accountId) {
  const platformId = "zcode";
  const touch = await fetchTouch(host, accountId);
  if (touch.state === "missing") {
    logClaimAttempt(host, { accountId, platformId, offers: null, action: "none", state: "missing", message: "本地没有会话" });
    return null;
  }
  if (touch.state === "missing_device") {
    logClaimAttempt(host, { accountId, platformId, offers: null, action: "none", state: "missing_device", message: touch.message });
    const snapshot = { at: touch.at, state: "missing_device", message: touch.message };
    await recordClaim(host, accountId, snapshot);
    return snapshot;
  }
  if (touch.state === "unauthorized") {
    logClaimAttempt(host, { accountId, platformId, offers: null, action: "none", state: "unauthorized", message: touch.message });
    const snapshot = { at: touch.at, state: "unauthorized", message: touch.message };
    await recordClaim(host, accountId, snapshot);
    return snapshot;
  }
  if (touch.state === "failed") {
    logClaimAttempt(host, { accountId, platformId, offers: null, action: "none", state: "failed", message: touch.message });
    const snapshot = { at: touch.at, state: "failed", message: touch.message };
    await recordClaim(host, accountId, snapshot);
    return snapshot;
  }
  const offers = touch.offers ?? [];
  if (touch.invalid > 0) {
    host.log?.warn?.(`[ZCODE] 投放里有 ${touch.invalid} 条坏投放被丢弃（没有 plan_id）account=${accountId}`);
  }
  if (!offers.length) {
    logClaimAttempt(host, { accountId, platformId, offers: 0, action: "none", state: "none" });
    const snapshot = { at: touch.at, state: "none", message: "", ...offerFactsOf(offers) };
    await recordClaim(host, accountId, snapshot);
    return snapshot;
  }
  const offer = pickOffer(offers);
  if (!offer) {
    logClaimAttempt(host, { accountId, platformId, offers: offers.length, action: "none", state: "none" });
    const snapshot = { at: touch.at, state: "none", message: "", ...offerFactsOf(offers) };
    await recordClaim(host, accountId, snapshot);
    return snapshot;
  }
  const action = describeClaimedPlan(offer.name || offer.planId, offer.planId);
  const key = offerKeyOf(offer);
  const currentClaim = await loadClaimSnapshot(host, accountId);
  if (claimedKeysOf(currentClaim).includes(key)) {
    logClaimAttempt(host, {
      accountId, platformId, offers: offers.length, action, state: "already",
      planId: offer.planId, campaignId: offer.campaignId,
      message: "这个投放已经领过（网关记得），不再重复领取",
    });
    return currentClaim ?? null;
  }
  const result = await claimPlan(host, accountId, offer.planId);
  if (result.state === "claimed") {
    const effectiveAt = effectiveAtOfEntitlements(result.plan.entitlements);
    logClaimAttempt(host, {
      accountId, platformId, offers: offers.length, action, state: "claimed",
      effectiveAt, planId: offer.planId, campaignId: offer.campaignId,
    });
    const snapshot = {
      at: result.at, state: "claimed", message: "",
      ...offerFactsOf(offers),
      planName: offer.name || result.plan.planId,
      effectiveAt,
      planId: offer.planId, campaignId: offer.campaignId, code: 0,
      claimedKeys: [...claimedKeysOf(currentClaim), key],
    };
    await recordClaim(host, accountId, snapshot);
    return snapshot;
  }
  if (result.state === "missing") {
    logClaimAttempt(host, {
      accountId, platformId, offers: offers.length, action, state: "missing",
      planId: offer.planId, campaignId: offer.campaignId, message: "本地没有会话",
    });
    return null;
  }
  const terminal = result.state === "already" || result.state === "captcha";
  const code = "code" in result ? result.code : null;
  let message = result.message;
  if (result.state === "captcha") {
    message = `需在官方客户端点一次领取（网关过不了验证码）${result.message ? `：${result.message}` : ""}`;
  }
  logClaimAttempt(host, {
    accountId, platformId, offers: offers.length, action, state: result.state,
    message, planId: offer.planId, campaignId: offer.campaignId, code,
  });
  const snapshot = {
    at: result.at, state: result.state, message,
    ...offerFactsOf(offers),
    planId: offer.planId, campaignId: offer.campaignId, code,
    planName: offer.name ?? undefined,
    claimedKeys: terminal ? [...claimedKeysOf(currentClaim), key] : undefined,
  };
  await recordClaim(host, accountId, snapshot);
  return snapshot;
}

// jobs 面（jobs.ts 平移）：id=claim，间隔 30 分钟；run 收宿主给的单个账号（偏离条7）。
// 开关关着（ZCODE_AUTO_CLAIM=false）时一个请求都不发。
export const jobs = [
  {
    id: "claim",
    intervalMs: CLAIM_INTERVAL_MS,
    async run(accountRef) {
      const host = currentHost();
      if (!host) return;
      const enabled = await cfgFlag(host, "ZCODE_AUTO_CLAIM", true);
      if (!enabled) return;
      const accountId = String(accountRef?.accountId ?? accountRef?.id ?? "zcode");
      try {
        await claimOnce(host, accountId);
      } catch (e) {
        host.log?.warn?.(`[ZCODE] 账号 ${accountId} 的领取没跑成：${e instanceof Error ? e.message : String(e)}`);
      }
    },
  },
];

// 宿主周期任务按 dotted hook "jobs.run" 分发（admin/periodic.go）；数组本身没有 run 成员，
// 这里挂一个委托到 jobs[0].run 的自身属性，让 jobs.run 与 jobs[0].run 都能到达。
jobs.run = async function runClaimJob(accountRef) {
  return jobs[0].run(accountRef);
};

// ---------------------------------------------------------------------------
// 手动领取（claim-manual.ts 平移；导出给宿主接线，偏离条8）
// ---------------------------------------------------------------------------
async function fetchCaptchaConfig(hostArg, accountRef) {
  const host = resolveHostArg(hostArg);
  if (!host) return { state: "missing", at: Date.now() };
  const ref = accountRef && typeof accountRef === "object" ? accountRef : hostArg && typeof hostArg === "object" ? hostArg : {};
  const accountId = String(
    (typeof accountRef === "string" ? accountRef : "") || ref.accountId || ref.id || "zcode",
  );
  const session = await loadSession(host, accountId);
  if (!session) return { state: "missing", at: nowOf(host) };
  const base = await baseOf(host);
  const claimVersion = await claimVersionOf(host);
  const url = `${base}${CLIENT_CONFIGS_PATH}?app_version=${encodeURIComponent(claimVersion)}&platform=${encodeURIComponent(CLIENT_PLATFORM)}`;
  const headers = await platformApiHeaders(host, session, {});
  headers.accept = "application/json";
  let r;
  try {
    r = await host.http.fetch(url, { headers });
  } catch (e) {
    return { state: "failed", at: nowOf(host), message: `问不到客户端配置：${e instanceof Error ? e.message : String(e)}` };
  }
  const status = respStatus(r);
  if (status === 401 || status === 403) {
    return { state: "unauthorized", at: nowOf(host), message: `上游拒绝了这把令牌（HTTP ${status}）` };
  }
  if (!respOk(r)) return { state: "failed", at: nowOf(host), message: `上游答了 HTTP ${status}` };
  const body = parseJson(respText(r));
  if (!body) return { state: "failed", at: nowOf(host), message: "上游的答复不是 JSON" };
  if (body?.code !== undefined && body?.code !== null && Number(body.code) !== 0) {
    return { state: "failed", at: nowOf(host), message: `上游报了业务错误 ${body?.code ?? "?"}：${String(body?.msg ?? "")}` };
  }
  const captcha = body?.data?.configs?.captcha;
  if (!captcha || typeof captcha !== "object") {
    return { state: "ok", at: nowOf(host), config: { present: false, enabled: false, sceneId: "", prefix: "", region: "" } };
  }
  return {
    state: "ok",
    at: nowOf(host),
    config: {
      present: true,
      enabled: captcha.enabled !== false,
      sceneId: String(captcha.sceneId ?? captcha.scene_id ?? ""),
      prefix: String(captcha.prefix ?? ""),
      region: String(captcha.region ?? ""),
    },
  };
}

async function loadClaimOk(host, accountId) {
  const raw = await storeGet(host, claimOkKey(accountId));
  if (Array.isArray(raw)) return new Set(raw.map((s) => String(s)));
  if (raw === null) return new Set();
  return new Set();
}
async function saveClaimOk(host, accountId, set) {
  await storeSet(host, claimOkKey(accountId), [...set]);
}
function logManualClaim(host, fields) {
  const parts = [
    `[ZCODE] manual claim account=${fields.providerId} platform=${fields.platformId}`,
    `campaign=${fields.campaignId}`,
    `plan=${fields.planId}`,
    `outcome=${fields.outcome}`,
  ];
  if (fields.code !== undefined && fields.code !== null) parts.push(`code=${fields.code}`);
  parts.push(`took=${fields.durationMs}ms`);
  parts.push(`captcha=len:${fields.captchaParamLength}`);
  const message = String(fields.message ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
  if (message) parts.push(`msg=「${message}」`);
  const line = parts.join(" ");
  if (fields.outcome === "failed") host?.log?.warn?.(line);
  else host?.log?.info?.(line);
}
// 手动领取面（claim-manual.ts claimZcodePlanManually 平移）。
// Internal manual-claim core: reachable only through actions.claimManual, never as a bare export
async function claimManualWithHost(host, providerId, spec) {
  if (!host?.http?.fetch) throw new ZcodeError("宿主未提供 host.http.fetch，无法手动领取", "config", 500);
  const startedAt = nowOf(host);
  const planId = String(spec?.planId ?? "").trim();
  const campaignId = String(spec?.campaignId ?? "").trim();
  const captchaParam = String(spec?.captchaVerifyParam ?? "").trim();
  const captchaRegion = String(spec?.captchaRegion ?? "").trim();
  const finish = (outcome, extra = {}) => ({
    outcome,
    code: null,
    upstreamMessage: "",
    message: "",
    durationMs: nowOf(host) - startedAt,
    ...extra,
  });
  if (!planId) return finish("failed", { message: "没有 plan_id：不知道要领什么" });
  if (!(await loadSession(host, providerId))) {
    return finish("failed", { message: "本地没有会话（这个账号没登录）" });
  }
  if (!captchaParam) {
    return finish("failed", { message: "没有验证码参数：前端没有跑出阿里云的无感校验结果" });
  }
  const touch = await fetchTouch(host, providerId);
  if (touch.state !== "ok") {
    return finish("failed", {
      message:
        touch.state === "missing"
          ? "本地没有会话"
          : touch.state === "unauthorized"
            ? touch.message
            : `问不到投放：${touch.message}`,
    });
  }
  const offer = (touch.offers ?? []).find((o) => o.planId === planId);
  if (!offer) {
    return finish("no_offer", { message: "此刻没有这个可领的投放（plan_id 不在上游当前的投放里）" });
  }
  const key = offerKeyOf(offer);
  const currentCampaign = offer.campaignId || campaignId;
  const claimedOk = await loadClaimOk(host, providerId);
  const claimNow = await loadClaimSnapshot(host, providerId);
  const already =
    claimedOk.has(key) ||
    (claimNow?.state === "claimed" && claimNow.planId === planId && claimNow.campaignId === currentCampaign);
  if (already) {
    return finish("already", { message: "这个投放已经领过了，不再重复领取" });
  }
  const result = await claimPlan(host, providerId, planId, {
    captchaVerifyParam: captchaParam,
    captchaRegion,
  });
  let outcome;
  let extra;
  if (result.state === "claimed") {
    claimedOk.add(key);
    await saveClaimOk(host, providerId, claimedOk);
    const effectiveAt = result.plan.entitlements.map((e) => e.effectiveAt).filter(Boolean).sort()[0];
    outcome = "claimed";
    extra = { code: 0, upstreamMessage: "", message: "领到了", planName: offer.name || result.plan.planId, ...(effectiveAt ? { effectiveAt } : {}) };
  } else if (result.state === "already") {
    outcome = "already";
    extra = { code: result.code, upstreamMessage: result.message, message: result.message };
  } else if (result.state === "captcha") {
    outcome = "captcha_rejected";
    extra = { code: result.code, upstreamMessage: result.message, message: `上游把验证码判成无效：${result.message}` };
  } else if (result.state === "unauthorized") {
    outcome = "failed";
    extra = { code: null, upstreamMessage: "", message: result.message };
  } else if (result.state === "missing") {
    outcome = "failed";
    extra = { code: null, upstreamMessage: "", message: "本地没有会话" };
  } else {
    outcome = "failed";
    extra = { code: result.code, upstreamMessage: result.message, message: result.message };
  }
  const answer = finish(outcome, extra);
  logManualClaim(host, {
    providerId, platformId: "zcode", campaignId: currentCampaign, planId,
    outcome: answer.outcome, code: answer.code, message: answer.message,
    durationMs: answer.durationMs, captchaParamLength: captchaParam.length,
  });
  const state =
    outcome === "claimed" ? "claimed"
      : outcome === "already" ? "already"
        : outcome === "captcha_rejected" ? "captcha"
          : outcome === "no_offer" ? "none"
            : "failed";
  const snapshot = {
    at: nowOf(host),
    state,
    message: answer.message,
    ...(answer.planName ? { planName: answer.planName } : {}),
    ...(answer.effectiveAt ? { effectiveAt: answer.effectiveAt } : {}),
    planId,
    campaignId: currentCampaign,
    code: answer.code,
    ...(outcome === "claimed" ? { claimedKeys: [key] } : {}),
  };
  await recordClaim(host, providerId, snapshot);
  // 领完刷新额度缓存（TS refreshQuotaInSnapshot 的插件面：清本进程缓存，下一次 health 重问）。
  quotaCache.delete(providerId);
  return answer;
}

// The captcha SDK script the panel loads in the operator browser. The
// plugin owns this URL and hands it to the panel through claimStatus, so
// the panel never hardcodes a vendor script address of its own.
const CAPTCHA_SCRIPT_URL =
  "https://o.alicdn.com/captcha-frontend/aliyunCaptcha/AliyunCaptcha.js";

const CLAIM_OUTCOMES = ["claimed", "already", "captcha_rejected", "no_offer", "failed"];

// actions.claimStatus(host, ctx): what can this account claim right now,
// plus the captcha parameters the panel needs to run one verification.
// Offer entries carry the claimed flag from the gateway's own claim memory
// so the panel can disable already-claimed offers without asking twice.
async function claimStatusAction(hostArg, ctx) {
  const host = resolveHostArg(hostArg);
  const accountId = String(ctx?.accountId ?? ctx?.id ?? "zcode");
  const emptyCaptcha = {
    provider: "aliyun-traceless",
    params: { scriptUrl: "", sceneId: "", prefix: "", region: "", language: "cn" },
  };
  if (!host) {
    return { ok: false, message: "宿主不可用", claimable: false, offers: [], captcha: emptyCaptcha };
  }
  let captcha = emptyCaptcha;
  const cfg = await fetchCaptchaConfig(host, { accountId });
  if (cfg.state === "ok" && cfg.config?.present) {
    captcha = {
      provider: "aliyun-traceless",
      params: {
        scriptUrl: cfg.config.enabled ? CAPTCHA_SCRIPT_URL : "",
        sceneId: cfg.config.sceneId,
        prefix: cfg.config.prefix,
        region: cfg.config.region,
        language: "cn",
      },
    };
  }
  const touch = await fetchTouch(host, accountId);
  if (touch.state !== "ok") {
    const message =
      touch.state === "missing" ? "本地没有会话（这个账号没登录）" : touch.message || "问不到投放";
    return { ok: false, message, claimable: false, offers: [], captcha };
  }
  const claimedOk = await loadClaimOk(host, accountId);
  const snapshot = await loadClaimSnapshot(host, accountId);
  const offers = (touch.offers ?? []).map((o) => {
    const key = offerKeyOf(o);
    const claimed =
      claimedOk.has(key) ||
      (snapshot?.state === "claimed" && snapshot.planId === o.planId && snapshot.campaignId === o.campaignId);
    return {
      id: key,
      title: o.name ?? "",
      priority: num(o.priority),
      claimed,
      offer: { planId: o.planId, campaignId: o.campaignId },
    };
  });
  return { ok: true, message: "", claimable: offers.some((o) => !o.claimed), offers, captcha };
}

// actions.claimManual(host, ctx, input): input is {offer:{planId,campaignId},
// challenge:{provider,token,region}}. The return shape is the
// panel contract: outcome is one of the six words, title names the plan,
// effectiveAtMs is unix millis or null, upstreamMessage is upstream's own.
async function claimManualAction(hostArg, ctx, input) {
  const host = resolveHostArg(hostArg);
  const accountId = String(ctx?.accountId ?? ctx?.id ?? "zcode");
  const offer = input?.offer && typeof input.offer === "object" ? input.offer : {};
  const challenge = input?.challenge && typeof input.challenge === "object" ? input.challenge : {};
  const answer = await claimManualWithHost(host, accountId, {
    planId: offer.planId ?? "",
    campaignId: offer.campaignId ?? "",
    captchaVerifyParam: challenge.token ?? "",
    captchaRegion: challenge.region ?? "",
  });
  const effectiveAtMs = answer.effectiveAt ? Date.parse(answer.effectiveAt) : NaN;
  return {
    ok: answer.outcome === "claimed" || answer.outcome === "already",
    message: answer.message ?? "",
    outcome: CLAIM_OUTCOMES.includes(answer.outcome) ? answer.outcome : "unknown",
    title: answer.planName ?? "",
    effectiveAtMs: Number.isFinite(effectiveAtMs) ? effectiveAtMs : null,
    upstreamMessage: answer.upstreamMessage ?? "",
  };
}

export const actions = {
  claimStatus: claimStatusAction,
  claimManual: claimManualAction,
};

// OAuth 登录头与参考 auth.ts 逐字段一致：init 四头、poll 三头。
// 模型/平台归因头（X-Device-Mid、ai-sdk UA 等）不属于 OAuth 端点契约。
async function oauthInitHeaders(host, token) {
  const version = await versionOf(host);
  return {
    "content-type": "application/json",
    accept: "application/json",
    authorization: `Bearer ${token}`,
    "user-agent": `ZCode/${version}`,
  };
}
async function oauthPollHeaders(host, token) {
  const version = await versionOf(host);
  return {
    accept: "application/json",
    authorization: `Bearer ${token}`,
    "user-agent": `ZCode/${version}`,
  };
}

// ---------------------------------------------------------------------------
// 浏览器登录（auth.ts 平移）：init + poll。JWT 没有刷新通道，过期只能重登。
// ---------------------------------------------------------------------------
async function beginLogin(host, platform) {
  const pollToken = await randomHex64(host);
  if (!pollToken) {
    throw new ZcodeError("宿主未提供随机源（host.crypto.randomBytes / host.uuid），无法生成 poll token", "config", 500);
  }
  const base = await baseOf(host);
  const r = await host.http.fetch(`${base}${OAUTH_INIT_PATH}`, {
    method: "POST",
    headers: await oauthInitHeaders(host, pollToken),
    body: JSON.stringify({ provider: platform }),
  });
  const text = respText(r);
  if (!respOk(r)) {
    throw new ZcodeError(`ZCode 登录发起失败（HTTP ${respStatus(r)}）：${text.slice(0, 200)}`, "upstream", 502);
  }
  const body = parseJson(text) ?? {};
  const data = body?.data ?? {};
  const flowId = String(data.flow_id ?? "");
  const authorizeUrl = String(data.authorize_url ?? "");
  if (!flowId || !authorizeUrl) {
    throw new ZcodeError(`ZCode 登录发起没有拿到 flow_id：${text.slice(0, 200)}`, "upstream", 502);
  }
  return {
    flowId,
    pollToken: String(data.poll_token ?? pollToken),
    authorizeUrl,
    expiresAtMs: expiresAtMsOf(data.expires_at, host),
  };
}
function expiresAtMsOf(raw, host) {
  const n = Number(raw ?? 0);
  if (!Number.isFinite(n) || n <= 0) return nowOf(host) + POLL_TIMEOUT_MS;
  return n < 1e11 ? n * 1000 : n;
}
async function pollLoginOnce(host, login, accountId) {
  const base = await baseOf(host);
  const r = await host.http.fetch(`${base}${OAUTH_POLL_PATH}/${encodeURIComponent(login.flowId)}`, {
    headers: await oauthPollHeaders(host, login.pollToken),
  });
  const body = parseJson(respText(r)) ?? {};
  const data = body?.data ?? {};
  const status = String(data.status ?? "").toLowerCase();
  if (status === "ready" || status === "success") {
    const token = String(data.token ?? "");
    if (!token) return { state: "failed", message: "ZCode 说登录好了，但没有给 token" };
    const now = nowOf(host);
    const session = {
      token,
      accessToken: String(data?.zai?.access_token ?? data?.bigmodel?.access_token ?? "") || undefined,
      userId: String(data?.user?.user_id ?? "") || undefined,
      provider: String(data?.provider ?? DEFAULT_PROVIDER),
      deviceId: await deviceIdOf(host, accountId),
      generation: 1,
      loginAtMs: now,
      expiresAtMs: now + SESSION_TTL_MS,
    };
    return { state: "approved", session };
  }
  if (status === "failed" || status === "error") {
    return { state: "failed", message: String(body?.msg ?? data?.message ?? "ZCode 登录失败") };
  }
  if (status === "expired") {
    return { state: "expired", message: "登录窗口过期了" };
  }
  return { state: "pending" };
}
// loginFlow 三步（auth.ts zcodeLoginFlow 平移；commit 是唯一落库点）。
export const loginFlow = {
  method: "browser",
  label: "zcode",
  timeoutMs: POLL_TIMEOUT_MS,
  pollIntervalMs: POLL_INTERVAL_MS,
  async begin(hostArg, ctx) {
    const host = resolveHostArg(hostArg);
    if (!host?.http?.fetch) throw new ZcodeError("宿主未提供 host.http.fetch，无法发起浏览器登录", "config", 500);
    const platform = await cfgString(host, "ZCODE_PROVIDER", DEFAULT_PROVIDER);
    const accountId = String(ctx?.accountId ?? ctx?.id ?? "zcode");
    const login = await beginLogin(host, platform);
    return {
      method: "browser",
      authorizationUrl: login.authorizeUrl,
      userCode: "",
      expiresAtMs: login.expiresAtMs,
      message: "请在浏览器中打开上方链接并完成登录，之后此处会自动显示为已登录。",
      state: { login },
    };
  },
  async poll(hostArg, ctx, ticket) {
    const host = resolveHostArg(hostArg);
    if (!host?.http?.fetch) throw new ZcodeError("宿主未提供 host.http.fetch，无法轮询浏览器登录", "config", 500);
    const login = ticket?.state?.login;
    if (!login || typeof login !== "object") throw new ZcodeError("登录票据里没有登录状态", "config", 500);
    const accountId = String(ctx?.accountId ?? ctx?.id ?? "zcode");
    const r = await pollLoginOnce(host, login, accountId);
    if (r.state === "approved") return { state: "approved", session: r.session };
    if (r.state === "failed") return { state: "failed", message: r.message ?? "登录未成功。" };
    if (r.state === "expired") return { state: "expired", message: r.message ?? "登录窗口过期了。" };
    return { state: "pending" };
  },
  async commit(hostArg, ctx, session) {
    const host = resolveHostArg(hostArg);
    if (!host?.store?.set) throw new ZcodeError("宿主未提供 host.store，无法保存会话", "config", 500);
    const accountId = String(ctx?.accountId ?? ctx?.id ?? "zcode");
    await storeSet(host, sessionKey(accountId), session);
    return sessionKey(accountId);
  },
};

// quota 面走 quotaProbe 导出（统一形状 §3.1，health 已退役）。startup 面 TS 无（纯登录会话，无自登录）—— 不导出。
