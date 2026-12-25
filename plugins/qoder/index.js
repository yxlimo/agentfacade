// plugins/qoder/index.js — Qoder 模拟端插件（JS 形态，照 plugins/minimax/index.js 同形）。
//
// 数据面照 TS 现行平移（源：旧 TS 版/lib/qoder/，只读对照）：
//   index.ts         登记面：login/health/credential/forward/startup 五个钩子
//   kind.ts          kind 数据面：kind/label/login/regions/policies/baseUrl/inferWith
//                    与 quotas/outOfCredits/recoverAt 的视图读法（视图归宿主，本插件只产 health 快照格）
//   auth/endpoints.ts 两区端点表（site/openapi/inferLegacy）与 client id、轮询节奏、UA
//   auth/session.ts  会话记录形状与 session:provider:<账号> 键
//   auth/device.ts   本地挑战（无服务端 device code）：verifier/challenge/nonce、
//                    404=等扫码、parseGrant（token/device_token 双拼）
//   auth/login.ts    loginFlow 三步（begin/poll/commit）与 login 全链
//   auth/refresh.ts  定时换令牌（refresh token 轮换、一次性）、qoderStatus 形状
//   deliver/convert.ts 请求面：方言转 OpenAI、effort→tier、region 来自平台行、
//                    非流式 collectOpenAIChunks 组装
//   deliver/legacy.ts 帧级重试与等待：排队判定（结构判据）、等待秒数、
//                    QODER_SKIP_QUEUE_WAIT（默认关）、no-credit 固定口径、QueueHint
//   legacy/request.ts COSY 签名请求：身份 JSON→AES→RSA→base64→md5 签名；
//                    请求体（chat_context/response_meta 的 tool 轮次形状）、
//                    Qoder 自定义 base64、Bearer COSY.<payload>.<signature>
//   legacy/frames.ts 私有 SSE 帧解包：外层信封 status/code 判错、内层 body 解包成 chunk
//   queue.ts         排队答复解析（双层 JSON 解包）、QueuedError 的客户端口径（429）
//   credits.ts       账号状态（whitelistStatus 四态）与额度（plan/addOn 双池、
//                    never-expires 哨兵判据）
//   health.ts        一轮快照：{account, credits, quota} 三格
//   credential.ts    面板「试一下/刷新一下」：test 问账号状态，refresh 只读会话不换令牌
//   session.ts       启动无会话自登录（ensure/describe）
//   benefits.ts      每日签到活动领取（Cosy-ClientType: 10 是开关，窗口起点判新旧）
//   models.ts        静态目录（两套 key 词表、tier 条目、CN 无 dfmodel）
//   config-group.ts  面板设置分段规则（QODER_ 前缀）
//   sgsdk.ts         不平移（见偏离条；TS 头注明说未接线，本插件面无原生组件执行原语）
// IO 只经宿主原语：host.http.fetch / host.store / host.config / host.log / host.now / host.uuid。
// 本模块不碰 fetch/process/require 全局做 IO。
//
// 插件契约（方案 §3 + §4 走法 A）：manifest + 钩子；forward 走法 A 两面——
//   forward(req, emit)        整请求级自取：插件自己组 COSY 签名请求，经
//                             host.http.fetch 发出，缓冲响应整段译成 ir 事件经 emit 回宿主。
//   forwardStream(req, frame, emit)  宿主 CallStream 逐帧喂已取到的上游帧文本
//                             （宿主已剥 data: 前缀，strm.go），插件逐帧解包 COSY 信封
//                             并译成 ir 事件 JSON emit。
// 两面共用同一份 COSY 帧 → OpenAI chunk → ir 事件译法（与 go dialect chat.go 的流式译法对齐）。
// emit 的事件形状 = ir.Event 的 JSON 线形：{Kind:<序号>, Text/Usage/Stop/...}
// （Kind 序号以 go/internal/ir/ir.go EventKind iota 为准：KStart=0 KText=1 KThink=2
//  KThinkStart=3 KSig=4 KSealed=5 KToolStart=6 KToolArgs=7 KSearch=8 KAdvice=9
//  KStop=10 KUsage=11 KError=12 KAlive=13。）
//
// 唯一协议（legacy 双路取舍结论）：TS deliver 只有 COSY 一条路——官方客户端
// 1.1.86 的 host 表已下线 OpenAI 方言宿主、model_server_transport gate 默认关
// （legacy.ts 头注、endpoint 头注双证），两区同一端点。本插件不给 openai 传输面
// 留入口；req 里若带已转好的 OpenAI 目标面请求（req.body）也只抽 messages/tools
// 走 COSY，不直发 openai 端点。
export const manifest = {
  id: "qoder",
  api: "^1",
  version: "1.1.0",
  label: "Qoder（全球区）",
  platforms: [
    {
      // 全球区独立插件；中国区在 plugins/qoder-cn。kind 照 TS，显示名走顶层 label。
      kind: "qoder",
      // TS kind.ts login（device flow：本地挑战 + 轮询，auth/device.ts）。
      login: "device",
      // TS kind.ts inferWith：推理凭据即登录会话（dt- token 本身当 security_oauth_token）。
      inferWith: "session",
      // TS kind.ts policies。
      policies: ["single", "fallback"],
      // 全球区 inferLegacy 默认值。
      defaultBaseUrl: "https://api2.qoder.sh",
      // 静态代码目录：宿主按此间隔调用 catalogRefresh；面板不显示手动刷新按钮。
      modelRefreshIntervalMs: 1800000,
      manualModelRefreshDisabled: true,
      // 全球区实际请求域名；中国区域名在 qoder-cn。
      allowedHosts: [
        "qoder.com",
        "openapi.qoder.sh",
        "api2.qoder.sh",
      ],
    },
  ],
  // 面板设置分段规则，原样平移（TS config-group.ts）。
  configGroups: [{ prefix: "QODER_", group: "qoder" }],
  configFields: [
    {
      key: "QODER_LEGACY_RETRY_MS",
      label: "排队重试间隔",
      type: "number",
      fallback: "10000",
      description: "Qoder 旧协议排队后隔多久重试（秒）",
      unit: "milliseconds",
    },
    {
      key: "QODER_SKIP_QUEUE_WAIT",
      label: "排队时不等待",
      type: "boolean",
      fallback: "false",
      description: "开着时排队不等待，直接交给下一个目标。关着时先等一次再放弃",
    },
    { key: "QODER_CN_OPENAPI_BASE", label: "中国区 OpenAPI 地址", type: "string" },
    { key: "QODER_GLOBAL_OPENAPI_BASE", label: "全球区 OpenAPI 地址", type: "string" },
    { key: "QODER_CN_INFER_BASE", label: "中国区推理地址", type: "string" },
    { key: "QODER_GLOBAL_LEGACY_BASE", label: "全球区推理地址", type: "string" },
    { key: "QODER_USER_AGENT", label: "User-Agent", type: "string" },
    { key: "QODER_REFRESH_BUFFER_MS", label: "会话刷新提前量", type: "number", fallback: "86400000", unit: "milliseconds" },
    { key: "QODER_EFFORT_TIERS", label: "思考档位", type: "string" },
    { key: "QODER_ACCOUNT_NAME", label: "账号名", type: "string" },
    { key: "QODER_USER_TYPE", label: "用户类型", type: "string", fallback: "personal_professional_trial" },
    { key: "QODER_POLL_INTERVAL_MS", label: "轮询间隔", type: "number", fallback: "1000", unit: "milliseconds" },
    { key: "QODER_POLL_TIMEOUT_MS", label: "轮询超时", type: "number", fallback: "300000", unit: "milliseconds" },
  ],
};

// ---------------------------------------------------------------------------
// 有意偏离 TS（逐条；背景：插件无 fs/process/node:crypto/timer，IO 只经宿主原语）
// ---------------------------------------------------------------------------
// 1. 方言转换不在插件：TS deliver 用 convertRequest(body, 客户端方言, "openai")
//    把请求转成 OpenAI 面。本插件按 §3/§4 收纯数据面 req（model/input items/
//    stream/tools/账号引用，§5.1 归一面），只做 COSY 目标面重写：messages/tools
//    抽取、固定 max_tokens=32000（QODER_CLIENT_MAX_TOKENS）。req.body 若已是
//    OpenAI 目标面整包则在其上取 messages/tools。转换层在宿主（pipeline/dialect）。
// 2. COSY 签名需要 RSA 公钥加密与 AES-128-CBC：宿主 host 原语表（§4）无 crypto 面。
//    定门：host.crypto.encryptSecret(pem, plaintext)（与 intern-ai 插件同名同形：
//    RSA-PKCS1v15 加密回 base64）与 host.crypto.aes128CbcEncrypt(key, iv, plaintext)
//    （AES-128-CBC/PKCS7、key=iv=temp_key 的 16 ASCII 字符，回 base64）。两门缺一，
//    forward 抛 config 错说清缺什么（不假装、不降级成明文请求）。纯 JS RSA/AES 不做：
//    moejs 运行时 BigInt/字节面未定，错签名比报错更难查。门存在时结果与 node:crypto 的
//    publicEncrypt / aes-128-cbc 逐字节同形（输入输出契约同）。
// 3. MD5 签名：优先 host.crypto.md5（宿主若提供）；没有用本文件纯 JS MD5 实现
//    （与 node:crypto 的 md5 同结果，冒烟时与 node:crypto 对拍验证）。COSY 签名是
//    md5 by protocol，换 sha256 会被上游拒（legacy/request.ts 头注口径保留）。
// 4. PKCE challenge 的 sha256：优先 host.crypto.sha256；没有就抛 config 错
//    （同 minimax/intern-ai 先例）。verifier 优先 host.crypto.randomBytes；没有则用
//    host.uuid() 拼（宿主侧 crypto/rand，是现行宿主原语里唯一的随机源）。
// 5. 设备指纹派生（deriveDeviceIdentity）需要 HMAC-SHA256：定门
//    host.crypto.hmacSha256(key, text) 回字节数组/hex/base64url 三形态都认。
//    门缺时整条派生跳过、回退登录时存下的机器三件套（TS deviceIdentity() 无盐时
//    同样回退的形状）——盐的生成与存放见条6。
// 6. deviceSalt 的存放：TS 是全装共一份（store 键 salt:device，值 {salt}）。
//    插件的 host.store 按账号作用域（hostapi.go：get/set 只带 key、账号由宿主绑定），
//    存不下全装键。本插件仍用同键名 salt:device、首次没有时生成 32 字节盐存回——
//    实际每账号一份盐。派生稳定性保住（同账号同盐同 userId → 同指纹），
//    跨账号的盐隔离比 TS 更强；代价是一台装多账号时各账号盐不同（指纹派生本就按
//    账号隔离，不受影响）。丢盐的后果与 TS 一致（新指纹，不是丢登录）。
// 7. benefits 的窗口记忆（claimedWindows Map）：模块级内存同 TS；进程重启照样
//    最多多试一次（平台会回 replayed），口径不变。不落 store（TS 也不落）。
// 8. health 返回 TS 快照格形状（account/credits/quota 三格 + probe 四态照
//    vendorProbe），不产出 kind.quotas/outOfCredits/recoverAt 的视图——视图归宿主
//    （同 minimax 条9；三格读法见 kind.ts，交付报告列出处供宿主接线）。
// 9. kind.refresh（定时器换令牌）：§3 钩子表无此面。refreshSession 函数照 TS 语义
//    导出给宿主调度接线（未接线前不可达）；请求路径不换令牌的纪律在插件面原样：
//    会话已过期直接抛错（同 TS ensureCredential 对已死令牌的口径）。
// 10. forward() 走 host.http.fetch 的缓冲响应（宿主 fetch 整段读回）：排队重试在
//     插件内循环（与 TS legacyWithRetry 同位置）；流式主路的逐帧翻译是
//     forwardStream。两面共用解包译法。队列等待保留单次有界等待（legacyWaitMs
//     夹 [0, 60000]，QODER_SKIP_QUEUE_WAIT 可关），不循环吞掉整个调用时限。
// 11. 等待类节奏：queue-wait 的等待、startup.ensure 的轮询间隔统一用宿主原语
//     host.sleep（受当前 hook 调用时限约束，超限/取消即 reject）；缺少 host.sleep
//     视为宿主版本不兼容，明确抛 config 错（不静默降级）。同 minimax 条6 口径。
// 12. 客户端走了停上游（TS runUnderClientGone）与结算（settlement）：插件面归宿主
//     管道；forwardStream 排到排队帧即出 KError(queued) 交宿主换目标，不在此面等待。
//     forward() 的返回值带 upstreamError/queued 面供宿主结算（见 forward 头注）。
// 13. 上游拒绝文案的客户端抹洗（TS scrubForClient/scrubForLog）：插件无抹洗原语，
//     KError.Text 放上游原文并按 TS 同口径截断（客户端面 300、日志面 500）；宿主
//     落盘/回客户端前须经其 log-scrub 面处理（§4 脱敏在宿主），同 minimax 条11。
// 14. TS credits.ts 的两处 hint 里 clearHint(sessionId(region)) 传的是 region 而非
//     providerId（sessionId 收到 "cn"/"global" 当账号 id 用），是现行 bug。
//     fixture 探针坐实它拼出 session:provider:cn。本插件改传 accountId 拼对键名，
//     并在此标注。clearHint 的原文（「在面板上选这个账号点『清除凭据』」类文案）是
//     宿主面：插件只给 session:provider:<账号> 键名让宿主拼它自己的提示模板。
// 15. sgsdk.ts 不平移：TS 头注明说「Not wired into the gateway」——它只被
//     activity/health 的可选探测引用，benefits 的实测结论是机器头不影响领取、
//     Cosy-ClientType: 10 才是开关。插件运行时无 spawn/fs 原语，那条面没有落点；
//     allowedHosts 因此不含 umid 域，benefits 也不发任何机器头（同 TS 现行）。
// 16. ensureCredential 的 CACHE_MS(5s) 缓存层不做：插件每请求读 host.store 现行值
//     （store 本身即当前会话的唯一持有者）。QODER_AUTH_CACHE_MS 配置面保留在常量表
//     注释里，插件面无对应物（同 minimax 条2 的文件模式凭据源口径）。

// ---------------------------------------------------------------------------
// 地址与常量（TS 真值；env 覆写经 host.config.get 在调用时读，缺省落表内默认）
// ---------------------------------------------------------------------------

const LEGACY_PATH = "/algo/api/v2/service/pro/sse/agent_chat_generation"; // endpoints.ts LEGACY_PATH
// TS endpoints.ts：client id（prod 那把；daily/test 是另一把，网关只用 prod）。
const CLIENT_ID = "e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb";
// TS endpoints.ts 两区默认表（FLAG 面）：
const ENDPOINT_DEFAULTS = {
  cn: {
    site: "https://qoder.cn",
    openapi: "https://openapi.qoder.com.cn",
    inferBase: "https://gateway.qoder.com.cn",
  },
  global: {
    site: "https://qoder.com",
    openapi: "https://openapi.qoder.sh",
    // 官方客户端 1.1.86 默认的推理宿主（endpoints.ts 头注）。
    inferBase: "https://api2.qoder.sh",
  },
};
// openapi 覆写键随区不同名（TS endpoints.ts 原样，注意别名不对称点全记下了）。
const OPENAPI_SETTING = { cn: "QODER_CN_OPENAPI_BASE", global: "QODER_GLOBAL_OPENAPI_BASE" };
const INFER_SETTING = { cn: "QODER_CN_INFER_BASE", global: "QODER_GLOBAL_LEGACY_BASE" };

const USER_AGENT_DEFAULT = "qoder/1.1.86"; // endpoints.ts USER_AGENT（QODER_USER_AGENT）
const COSY_VERSION = "0.1.43"; // legacy/request.ts COSY_VERSION
const SERVER_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDA8iMH5c02LilrsERw9t6Pv5Nc
4k6Pz1EaDicBMpdpxKduSZu5OANqUq8er4GM95omAGIOPOh+Nx0spthYA2BqGz+l
6HRkPJ7S236FZz73In/KVuLnwI8JJ2CbuJap8kvheCCZpmAWpb/cPx/3Vr/J6I17
XcW+ML9FoCI6AOvOzwIDAQAB
-----END PUBLIC KEY-----`; // legacy/request.ts（协议未轮换过）
const QODER_CLIENT_MAX_TOKENS = 32000; // models.ts QODER_CLIENT_MAX_TOKENS（官方客户端常量）

const REFRESH_BUFFER_MS_DEFAULT = 24 * 60 * 60 * 1000; // endpoints.ts REFRESH_BUFFER_MS（QODER_REFRESH_BUFFER_MS）
const WARN_MS = 7 * 24 * 60 * 60 * 1000; // endpoints.ts WARN_MS（插件面仅描述用）
const POLL_INTERVAL_MS_DEFAULT = 1000; // endpoints.ts POLL_INTERVAL_MS（QODER_POLL_INTERVAL_MS）
const POLL_TIMEOUT_MS_DEFAULT = 5 * 60 * 1000; // endpoints.ts POLL_TIMEOUT_MS（QODER_POLL_TIMEOUT_MS）
// CACHE_MS=5000（QODER_AUTH_CACHE_MS）插件面无对应物，见偏离条16。

const LEGACY_MAX_WAIT_MS = 60_000; // deliver/legacy.ts LEGACY_MAX_WAIT_MS
const LEGACY_QUEUE_WAITS = 1; // deliver/legacy.ts LEGACY_QUEUE_WAITS（实测：等满 60s 还排队）
const LEGACY_RETRY_MS_DEFAULT = 10000; // router/handle/context.ts LEGACY_RETRY_MS（QODER_LEGACY_RETRY_MS）
const QUEUE_HINT =
  "上游把这个模型排进了队列：等到它给的时间再试，可能还在排队。换一个上游或换一个模型才有用，稍后再试这个模型。"; // deliver/legacy.ts QUEUE_HINT（两模式同一句，不声称等过）

const SALT_ID = "salt:device"; // upstream/device-identity.ts SALT_ID
// credits.ts never-expires 哨兵与百年判据（qoderResetsAt）。
const NEVER_EXPIRES_SENTINEL_MS = 253402214400000;
const NEVER_EXPIRES_AFTER_MS = 100 * 365.25 * 24 * 60 * 60 * 1000;

// ir.Event Kind 序号（go/internal/ir/ir.go EventKind iota）。
const K = {
  Start: 0, Text: 1, Think: 2, ThinkStart: 3, Sig: 4, Sealed: 5,
  ToolStart: 6, ToolArgs: 7, Search: 8, Advice: 9, Stop: 10, Usage: 11, Error: 12, Alive: 13,
};

// 模型目录（models.ts QODER_MODELS，13 条逐条平移；tier 条目在首）。
// 字段：id（客户端看的）/name/multiplier/key（网关要的）/reasoning/backend?/context?/maxOutput/kind。
const QODER_MODELS = [
  { id: "auto", name: "Auto", multiplier: "0.5×", key: "auto", reasoning: true, backend: "qwen3-coder-plus", context: 200000, maxOutput: 65536, kind: "tier" },
  { id: "qwen3.7-plus", name: "Qwen3.7-Plus", multiplier: "0.1×", key: "qmodel", reasoning: false, backend: "bailian-qwen3.7-plus", context: 1000000, maxOutput: 131072, kind: "model" },
  { id: "kimi-k2.8-preview", name: "Kimi-K2.8-Preview", multiplier: "0.8×", key: "kmodel", reasoning: false, backend: "oem-kimi-k2.7-code", maxOutput: 32768, kind: "model" },
  { id: "glm-5.3", name: "GLM-5.3", multiplier: "0.8×", key: "gmodel", reasoning: true, backend: "oem-glm-5", context: 180000, maxOutput: 131072, kind: "model" },
  { id: "deepseek-v4-pro", name: "DeepSeek-V4-Pro", multiplier: "0.5×", key: "dmodel", reasoning: true, backend: "oem-deepseek-v4-pro", context: 1000000, maxOutput: 393216, kind: "model" },
  { id: "minimax-m3.1-flash", name: "MiniMax-M3.1-Flash (→ M2.5)", multiplier: "0.1×", key: "mmodel", reasoning: true, backend: "oem-minimax-m2.5", context: 1000000, maxOutput: 131072, kind: "model" },
  { id: "deepseek-flash", name: "DeepSeek-Flash", multiplier: "0×", key: "dfmodel", reasoning: true, context: 1000000, maxOutput: 393216, kind: "model" },
  { id: "qwen3.8-flash", name: "Qwen3.8-Flash", multiplier: "0×", key: "qfmodel", reasoning: true, context: 180000, maxOutput: 131072, kind: "model" },
  { id: "qwen3.8-max", name: "Qwen3.8-Max", multiplier: "0.5×", key: "qmodel_38max", reasoning: true, context: 180000, maxOutput: 131072, kind: "model" },
  { id: "qwen3.7-max", name: "Qwen3.7-Max", multiplier: "0.5×", key: "qmodel_latest", reasoning: false, context: 1000000, maxOutput: 131072, kind: "model" },
  { id: "kimi-k3", name: "Kimi-K3", multiplier: "1.4×", key: "kmodel_latest", reasoning: false, context: 180000, maxOutput: 131072, kind: "model" },
  { id: "glm-5.3-flash", name: "GLM-5.3-Flash", multiplier: "0.1×", key: "gfmodel", reasoning: true, context: 1000000, maxOutput: 131072, kind: "model" },
  { id: "sonus", name: "Sonus", multiplier: "0×", key: "smodel", reasoning: true, context: 180000, maxOutput: 65536, kind: "model" },
];
const QODER_EFFORTS = ["low", "medium", "high", "max"]; // models.ts QODER_EFFORTS
// CN 目录剔除的 id（models.ts CN_UNAVAILABLE：dfmodel 在 CN 网关排队不清）。
const CN_UNAVAILABLE = new Set(["deepseek-flash"]);
// effort→tier 默认表（models.ts DEFAULT_EFFORT_TIERS）；QODER_EFFORT_TIERS 可覆写。
const DEFAULT_EFFORT_TIERS = { minimal: "auto", low: "auto", medium: "auto", high: "ultimate", max: "ultimate" };

class QoderError extends Error {
  constructor(message, kind = "config", status = 500) {
    super(message);
    this.kind = kind;
    this.status = status;
  }
}

// TS auth/session.ts sessionId = providerSecretId(providerId)（无后缀即此形状）。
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
const bareHost = (h) => String(h).replace(/\/+$/, "");
// 本插件只绑 manifest platforms[0] 一个平台行（全球区，defaultBaseUrl
// https://api2.qoder.sh）。槽位判据只看平台面：host.platform() 的
// baseUrl/platformId/label，其次调用方 ref 的同名字段；都没有时回落本条目
// 的槽位。不再有模块级可变 region，也不读 ref.region / session.region
// （历史会话里的 region 只是落盘标签，不参与路由）。
const PLUGIN_SLOT = "global";
function slotFromText(text) {
  const t = String(text ?? "").trim().toLowerCase();
  if (!t) return null;
  if (t === "cn" || t.endsWith("-cn") || t.includes(".cn") || t.includes("china") || t.includes("中国")) return "cn";
  if (t === "global" || t.includes("global") || t.includes("qoder.sh") || t.includes("qoder.com") || t.includes("全球")) return "global";
  return null;
}
function platformSlotOf(host, ref) {
  try {
    const p = host?.platform?.();
    if (p && typeof p === "object") {
      const s = slotFromText(p.baseUrl) ?? slotFromText(p.platformId) ?? slotFromText(p.label);
      if (s) return s;
    }
  } catch {}
  if (ref && typeof ref === "object") {
    const s = slotFromText(ref.baseUrl) ?? slotFromText(ref.platformId) ?? slotFromText(ref.label);
    if (s) return s;
  }
  return PLUGIN_SLOT;
}
// 只归一已算出的槽位字符串（"cn"/"global"），其余回落本插件槽位。
const regionKeyOf = (v) => (v === "cn" || v === "global" ? v : PLUGIN_SLOT);

function parseJson(text) {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}
// TS parseJsonObject（deliver/legacy.ts）：只认 { 开头且解出对象。
function parseJsonObject(text) {
  const arms = String(text ?? "").trim();
  if (!arms.startsWith("{")) return undefined;
  const parsed = parseJson(arms);
  return parsed && typeof parsed === "object" ? parsed : undefined;
}

// --- 纯 JS MD5（node:crypto md5 的等价实现；输入输出均为字符串，UTF-8 编码，与 minimax 同实现） ---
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
    else if ((b & 0xf0) === 0xe0) { cp = b & 0x1f; n = 3; }
    else if ((b & 0xf8) === 0xf0) { cp = b & 0x0f; n = 4; }
    else { cp = 0xfffd; n = 1; }
    if (cp === 0xfffd && n > 1) {
      n = 1;
    }
    for (let j = 1; j < n && i + j < bytes.length; j++) cp = (cp << 6) | (bytes[i + j] & 0x3f);
    i += n;
    if (cp > 0xffff) {
      out += String.fromCharCode(0xd800 + ((cp - 0x10000) >> 10), 0xdc00 + ((cp - 0x10000) & 0x3ff));
    } else {
      out += String.fromCharCode(cp);
    }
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
  const bitLenHi = Math.floor(bytes.length / 536870912) >>> 0;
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
      ext0(M, j, bytes, o);
    }
    let A = a0, B = b0, C = c0, D = d0;
    let F, g;
    for (let i = 0; i < 64; i++) {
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
function ext0(M, j, bytes, o) {
  M[j] = (bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16) | (bytes[o + 3] << 24)) >>> 0;
}

// --- base64（标准字母表编码 + base64url 双向；Qoder 自定义字母表在 COSY 面拼） ---
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function bytesToBase64(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += B64[a >> 2] + B64[((a & 3) << 4) | (b >> 4)];
    if (i + 1 < bytes.length) out += B64[((b & 15) << 2) | (c >> 6)];
    else out += "=";
    if (i + 2 < bytes.length) out += B64[c & 63];
    else out += "=";
  }
  return out;
}
function base64ToBytes(text) {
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
  return bytes;
}
function base64UrlEncodeBytes(bytes) {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function formBody(pairs) {
  return pairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join("&");
}

// legacy/request.ts qoderBase64Encode：标准 base64 三分重排后映射到 Qoder 字母表（= → $）。
const STD_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const CUSTOM_ALPHABET = "_doRTgHZBKcGVjlvpC,@aFSx#DPuNJme&i*MzLOEn)sUrthbf%Y^w.(kIQyXqWA!";
const TO_CUSTOM = new Map();
for (let i = 0; i < STD_ALPHABET.length; i++) TO_CUSTOM.set(STD_ALPHABET[i], CUSTOM_ALPHABET[i]);
TO_CUSTOM.set("=", "$");
function qoderBase64Encode(bytes) {
  const standard = bytesToBase64(bytes);
  const split = Math.floor(standard.length / 3);
  const rearranged = standard.slice(-split) + standard.slice(split, -split) + standard.slice(0, split);
  let out = "";
  for (const ch of rearranged) out += TO_CUSTOM.get(ch) ?? ch;
  return out;
}

// ---------------------------------------------------------------------------
// 宿主绑定（同既有插件形状）：模块求值期无 host，宿主分发时经 __bindHost 或全局 host 注入。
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
  // loginFlow 三步在 TS 侧带宿主富对象 ctx；本插件各步允许首参直接给 host（既有插件形状），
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
    throw new QoderError("宿主未提供 host.sleep 原语（宿主版本不兼容，无法等待）", "config", 500);
  }
  await fn.call(host, ms);
}
function uuidOf(host) {
  if (typeof host?.uuid === "function") return String(host.uuid());
  const g = globalThis.crypto;
  if (g && typeof g.randomUUID === "function") return g.randomUUID();
  return `u${nowOf(host)}-${Math.floor(Math.random() * 1e9)}`;
}

async function md5Of(host, text) {
  const fn = host?.crypto?.md5;
  if (typeof fn === "function") {
    const v = fn.call(host.crypto, text);
    return String(v && typeof v.then === "function" ? await v : v);
  }
  return pureMd5Hex(text);
}
async function sha256Base64Url(host, text) {
  const fn = host?.crypto?.sha256;
  if (typeof fn !== "function") {
    throw new QoderError("宿主未提供 crypto.sha256 原语，无法生成 PKCE 挑战（见偏离条4）", "config", 500);
  }
  const v = fn.call(host.crypto, text);
  const digest = v && typeof v.then === "function" ? await v : v;
  // 原语回 digest 的三种常见形状都认：base64url 字符串、hex 字符串、字节数组（同 minimax）。
  if (typeof digest === "string") {
    if (/^[0-9a-fA-F]{64}$/.test(digest)) {
      const bytes = [];
      for (let i = 0; i < digest.length; i += 2) bytes.push(parseInt(digest.slice(i, i + 2), 16));
      return base64UrlEncodeBytes(bytes);
    }
    return digest.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }
  if (Array.isArray(digest) || digest instanceof Uint8Array) return base64UrlEncodeBytes([...digest]);
  throw new QoderError("host.crypto.sha256 返回了不认得的形状", "config", 500);
}
async function randomVerifierOf(host) {
  // TS device.ts：randomBytes(32).toString("base64url")。
  const rb = host?.crypto?.randomBytes;
  if (typeof rb === "function") {
    const v = rb.call(host.crypto, 32);
    const bytes = v && typeof v.then === "function" ? await v : v;
    if (Array.isArray(bytes) || bytes instanceof Uint8Array) return base64UrlEncodeBytes([...bytes]);
    if (typeof bytes === "string") return bytes;
  }
  // 宿主 uuid 是 crypto/rand 出的（go pluginrt newUUID 同源）：两个拼成 64 字符，
  // 只是 verifier 本身无编码要求（challenge 按 ascii 算 sha256，上游拿 verifier 对账）。
  return uuidOf(host).replace(/-/g, "") + uuidOf(host).replace(/-/g, "");
}
// 字节归一：hex 字符串 / base64url 字符串 / 数组 / Uint8Array 都收成字节数组。
function digestBytesOf(digest) {
  if (Array.isArray(digest) || digest instanceof Uint8Array) return [...digest];
  if (typeof digest !== "string") return null;
  if (/^[0-9a-fA-F]+$/.test(digest) && digest.length % 2 === 0) {
    const bytes = [];
    for (let i = 0; i < digest.length; i += 2) bytes.push(parseInt(digest.slice(i, i + 2), 16));
    return bytes;
  }
  return base64ToBytes(digest);
}
async function hmacSha256Bytes(host, key, text) {
  const fn = host?.crypto?.hmacSha256;
  if (typeof fn !== "function") return null; // 门缺：调用方回退（偏离条5）
  const v = fn.call(host.crypto, key, text);
  const digest = v && typeof v.then === "function" ? await v : v;
  return digestBytesOf(digest);
}
async function rsaEncryptBase64(host, pem, plainText) {
  const fn = host?.crypto?.encryptSecret;
  if (typeof fn !== "function") {
    throw new QoderError(
      "宿主未提供 RSA 加密原语（host.crypto.encryptSecret），无法组 COSY 签名（见偏离条2）",
      "config",
      500
    );
  }
  const v = fn.call(host.crypto, pem, plainText);
  const out = v && typeof v.then === "function" ? await v : v;
  if (typeof out !== "string" || !out) throw new QoderError("host.crypto.encryptSecret 返回了空值", "config", 500);
  return out;
}
async function aesEncryptBase64(host, key, iv, plainText) {
  const fn = host?.crypto?.aes128CbcEncrypt;
  if (typeof fn !== "function") {
    throw new QoderError(
      "宿主未提供 AES-128-CBC 原语（host.crypto.aes128CbcEncrypt），无法组 COSY 签名（见偏离条2）",
      "config",
      500
    );
  }
  const v = fn.call(host.crypto, key, iv, plainText);
  const out = v && typeof v.then === "function" ? await v : v;
  if (typeof out === "string" && out) return out;
  if (Array.isArray(out) || out instanceof Uint8Array) return bytesToBase64([...out]);
  throw new QoderError("host.crypto.aes128CbcEncrypt 返回了不认得的形状", "config", 500);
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

// host.http.fetch 的响应面：真宿主回 {status, headers, body}，既有插件桩回 {status, headers, bodyText}。
// 两面都认（bodyText 优先——既有插件已按此读，真宿主侧由其桩/集成层对齐，见交付报告）。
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
// upstream/status.ts retryAfterMs 的插件面（同 minimax）：头优先、正文数字+单位宽松兜底。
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
// 会话与凭据（TS auth/session.ts + auth/refresh.ts 的插件面）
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
function credentialOf(session) {
  const now = Date.now();
  const remainingMs = num(session.expiresAtMs) - now;
  return {
    accessToken: String(session.accessToken ?? ""),
    generation: num(session.generation),
    expiresAtMs: num(session.expiresAtMs),
    remainingMs,
    status: remainingMs > 0 ? "authenticated" : "expired",
    region: PLUGIN_SLOT,
  };
}
function reloginHintText() {
  // TS ensureCredential 对已死会话的 hint（auth/refresh.ts expired 分支），键名直述（偏离条14）。
  return "会话被服务端拒绝。在面板上重新登录这个账号。";
}
function loginHintText(accountId, region) {
  // TS loginHint 的插件面：动作句保留，clearHint 文案归宿主（偏离条14）。
  void region;
  return `还没有登录 Qoder。用面板的设备登录给这个账号登录一次（数据库里这一行：${sessionKey(accountId)}）。凭据之后自动刷新。`;
}
async function requireSession(host, accountId) {
  const session = await loadSession(host, accountId);
  if (!session) throw new QoderError(loginHintText(accountId), "auth", 401);
  return session;
}
// ensureCredential 的插件面（TS auth/refresh.ts）：请求路径只取现行会话，
// 已过期抛 503（定时器换令牌，请求路径不换——同 minimax forward 的口径）。
async function requireUsableSession(host, accountId) {
  const session = await loadSession(host, accountId);
  if (!session) throw new QoderError(loginHintText(accountId), "auth", 503);
  if (num(session.expiresAtMs) <= nowOf(host)) {
    throw new QoderError(
      `access token expired (generation ${num(session.generation)})`,
      "服务会按临期刷新，若一直是这个状态，请在面板上重新登录这个账号。",
      503
    );
  }
  return session;
}
// qoderStatus 形状（TS auth/refresh.ts；kind.credential 的数据源，插件供 describe 与内部读）。
async function qoderStatusOf(host, accountId) {
  const session = await loadSession(host, accountId);
  const region = PLUGIN_SLOT;
  if (!session) {
    return { region, source: sessionKey(accountId), status: "anonymous", error: "no session", hint: loginHintText(accountId, region), remainingSec: undefined };
  }
  const remainingMs = num(session.expiresAtMs) - nowOf(host);
  return {
    region,
    source: sessionKey(accountId),
    status: remainingMs > 0 ? "authenticated" : "expired",
    clientId: session.clientId,
    userId: session.userId,
    generation: num(session.generation),
    expiresAt: new Date(num(session.expiresAtMs)).toISOString(),
    remainingSec: Math.round(remainingMs / 1000),
    warning: remainingMs <= 0,
    refreshBufferSec: Math.round(REFRESH_BUFFER_MS_DEFAULT / 1000),
    loginAt: new Date(num(session.loginAtMs)).toISOString(),
    lastRefreshAt: new Date(num(session.refreshedAtMs)).toISOString(),
  };
}

// vendorProbe 四态（provider-kinds.ts）。
const vendorOk = (host, value) => ({ state: "ok", value, at: nowOf(host) });
const vendorUnauthorized = (host, message) => ({ state: "unauthorized", message, at: nowOf(host) });
const vendorFailed = (host, message) => ({ state: "failed", message, at: nowOf(host) });
const vendorMissing = (host) => ({ state: "missing", at: nowOf(host) });

// ---------------------------------------------------------------------------
// 区域与端点解析（TS auth/endpoints.ts + auth/session.ts regionOf 的插件面）
// ---------------------------------------------------------------------------
// regionOf：显式（req/accountRef/session 行的 region）> global。这是插件面可得的
// 全部来源（TS 读平台行；宿主 Call 时账号行信息经 accountRef/req 带入）。
function regionOfRef(host, ref, _session) {
  return platformSlotOf(host, ref);
}
async function endpointsOf(host, region) {
  const dflt = ENDPOINT_DEFAULTS[regionKeyOf(region)];
  return {
    site: dflt.site,
    openapi: bareHost(await cfgString(host, OPENAPI_SETTING[regionKeyOf(region)], dflt.openapi)),
    inferLegacy: `${bareHost(await cfgString(host, INFER_SETTING[regionKeyOf(region)], dflt.inferBase))}${LEGACY_PATH}`,
  };
}
async function userAgentOf(host) {
  return cfgString(host, "QODER_USER_AGENT", USER_AGENT_DEFAULT);
}

// ---------------------------------------------------------------------------
// 设备指纹（TS upstream/device-identity.ts deriveDeviceIdentity + qoder auth/device.ts）
// ---------------------------------------------------------------------------
function asUuid(bytes) {
  const b = bytes.slice(0, 16);
  while (b.length < 16) b.push(0);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = b.map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
async function deviceSaltOf(host) {
  // TS：store 里 salt:device 的 {salt}；短于 32 字符就重生一次并存回（device-identity.ts）。
  let salt = "";
  try {
    const saved = await storeGet(host, SALT_ID);
    if (saved && typeof saved.salt === "string") salt = saved.salt;
  } catch {}
  if (salt.length >= 32) return salt;
  // 本应用的盐：32 字节随机 base64url（TS randomBytes(32).toString("base64url") 的插件面）。
  const rb = host?.crypto?.randomBytes;
  if (typeof rb === "function") {
    const v = rb.call(host.crypto, 32);
    const bytes = v && typeof v.then === "function" ? await v : v;
    if (Array.isArray(bytes) || bytes instanceof Uint8Array) salt = base64UrlEncodeBytes([...bytes]);
    else if (typeof bytes === "string") salt = bytes;
  }
  if (salt.length < 32) {
    salt = uuidOf(host).replace(/-/g, "") + uuidOf(host).replace(/-/g, "");
  }
  try {
    await storeSet(host, SALT_ID, { salt });
  } catch {}
  return salt;
}
// deriveDeviceIdentity(accountId=userId, salt)：HMAC-SHA256(salt, `${userId}:<label>`）。
// 返回 null 表示盐/HMAC 门不可用，调用方回退存下的机器三件套（偏离条5）。
async function deriveDeviceIdentityOf(host, accountId) {
  if (!accountId) return null;
  const salt = await deviceSaltOf(host);
  const mac = async (label) => hmacSha256Bytes(host, salt, `${accountId}:${label}`);
  const idB = await mac("id");
  const tokenB = await mac("token");
  const typeB = await mac("type");
  const codeB = await mac("code");
  const sessionB = await mac("session");
  if (!idB || !tokenB || !typeB || !codeB || !sessionB) return null;
  return {
    machineId: asUuid(idB),
    machineToken: base64UrlEncodeBytes(tokenB).slice(0, 50),
    machineType: typeB.map((x) => x.toString(16).padStart(2, "0")).join("").slice(0, 18),
    machineCode: codeB.map((x) => x.toString(16).padStart(2, "0")).join("").slice(0, 32),
    sessionId: asUuid(sessionB),
  };
}
function newMachineIdentityOf(host) {
  // TS device.ts newMachineIdentity：uuid 作 id、(uuid+uuid) 前 50 字符 base64url 作 token、
  // uuid 去横线前 18 作 type。TS 是 Buffer.from(seed,"utf8").toString("base64url")；插件面
  // 种子直接是 uuid 串，编码同形（base64url(utf8(seed)).slice(0,50)）。
  const seed = (uuidOf(host) + uuidOf(host)).slice(0, 50);
  return {
    machineId: uuidOf(host),
    machineToken: base64UrlEncodeBytes(utf8Bytes(seed)).slice(0, 50),
    machineType: uuidOf(host).replace(/-/g, "").slice(0, 18),
  };
}
// deviceIdentity(providerId)（TS auth/device.ts）：从已存会话的 userId 派生；未登录回 null。
async function deviceIdentityOf(host, accountId) {
  const session = await loadSession(host, accountId);
  if (!session?.userId) return null;
  return deriveDeviceIdentityOf(host, session.userId);
}
// machineFields（TS auth/refresh.ts）：派生指纹优先，派生不出（未登录过/门缺）回退存下的三件套。
async function machineFieldsOf(host, accountId, session) {
  const derived = session?.userId ? await deriveDeviceIdentityOf(host, session.userId) : null;
  if (derived) {
    return { machine_id: derived.machineId, machine_token: derived.machineToken, machine_type: derived.machineType };
  }
  return {
    machine_id: session?.machineId ?? "",
    machine_token: session?.machineToken ?? "",
    machine_type: session?.machineType ?? "",
  };
}

// ---------------------------------------------------------------------------
// 授权响应 → 会话记录（TS auth/device.ts parseGrant 的平移，逐字段）
// ---------------------------------------------------------------------------
function parseGrant(host, body, previous) {
  const b = isPlainObject(body) ? body : {};
  // 登录答复用 token/*_token，刷新答复用 device_token——同一把（TS parseGrant 注释）。
  const accessToken = strField(b, "token") || strField(b, "device_token");
  const refreshToken = strField(b, "refresh_token") || previous?.refreshToken || "";
  const userId = strField(b, "user_id") || previous?.userId || "";
  const now = nowOf(host);
  // expires_at 是 ISO 文本；expire_time 是相对秒数（TS 同判序）。
  let expiresAtMs = 0;
  if (typeof b.expires_at === "string") expiresAtMs = Date.parse(b.expires_at);
  if (!expiresAtMs && typeof b.expire_time === "number") expiresAtMs = now + b.expire_time * 1000;
  if (!expiresAtMs && previous) expiresAtMs = num(previous.expiresAtMs);
  let refreshExpiresAtMs = 0;
  if (typeof b.refresh_token_expires_at === "string") refreshExpiresAtMs = Date.parse(b.refresh_token_expires_at);
  if (!refreshExpiresAtMs && typeof b.refresh_token_expire_time === "number") {
    refreshExpiresAtMs = now + b.refresh_token_expire_time * 1000;
  }
  if (!refreshExpiresAtMs && previous) refreshExpiresAtMs = num(previous.refreshExpiresAtMs);
  if (!accessToken || !refreshToken || !expiresAtMs) {
    throw new QoderError("invalid token response", "Qoder 返回的 token 响应不完整。", 502);
  }
  const machine = previous && previous.machineId
    ? { machineId: previous.machineId, machineToken: previous.machineToken, machineType: previous.machineType }
    : newMachineIdentityOf(host);
  return {
    schemaVersion: 1,
    region: PLUGIN_SLOT,
    clientId: CLIENT_ID,
    accessToken,
    refreshToken,
    userId,
    expiresAtMs,
    refreshExpiresAtMs,
    ...machine,
    generation: num(previous?.generation ?? 0) + 1,
    loginAtMs: num(previous?.loginAtMs ?? 0) || now,
    refreshedAtMs: now,
  };
}

// ---------------------------------------------------------------------------
// 账号状态与额度（TS credits.ts 的平移；health/credential 共用）
// ---------------------------------------------------------------------------
function qoderResetsAt(host, expiresAt) {
  // credits.ts qoderResetsAt：非数字、哨兵、百年外都回 null（「永不到期」的占位）。
  if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) return null;
  const now = nowOf(host);
  if (expiresAt === NEVER_EXPIRES_SENTINEL_MS || expiresAt - now > NEVER_EXPIRES_AFTER_MS) return null;
  return new Date(expiresAt).toISOString();
}
function openapiHeaders(host, session, accessToken, ua) {
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
    "User-Agent": ua,
  };
  if (session?.machineToken) headers["Cosy-MachineToken"] = session.machineToken;
  if (session?.machineType) headers["Cosy-Machine-Type"] = session.machineType;
  return headers;
}
// credits.ts fetchQoderCredits：GET /api/v2/quota/usage，双池 + quotaExceeded + resetsAt。
async function fetchQoderCredits(host, accountId) {
  const session = await loadSession(host, accountId);
  if (!session) return vendorMissing(host);
  let cred;
  try {
    cred = await requireUsableSession(host, accountId);
  } catch (e) {
    return vendorFailed(host, `问不到额度：${e instanceof Error ? e.message : String(e)}`);
  }
  const region = PLUGIN_SLOT;
  const eps = await endpointsOf(host, region);
  const ua = await userAgentOf(host);
  let r;
  try {
    r = await host.http.fetch(`${eps.openapi}/api/v2/quota/usage`, {
      headers: openapiHeaders(host, session, cred.accessToken, ua),
    });
  } catch (e) {
    return vendorFailed(host, `问不到额度：${e instanceof Error ? e.message : String(e)}`);
  }
  const text = respText(r);
  if (!respOk(r)) {
    // 正文只在这一处拿得到：打日志留痕（抹洗归宿主，偏离条13；截断同 TS 的 300）。
    try {
      host.log?.warn?.(`[UPSTREAM] Qoder 额度查询 ${respStatus(r)}：${text.slice(0, 300)}`);
    } catch {}
    if (respStatus(r) === 401 || respStatus(r) === 403) {
      return vendorUnauthorized(host, `上游拒绝了这把令牌（HTTP ${respStatus(r)}）`);
    }
    return vendorFailed(host, `上游答了 HTTP ${respStatus(r)}`);
  }
  const body = parseJson(text);
  if (!body || typeof body !== "object") return vendorFailed(host, "上游的答复不是 JSON 对象");
  const pot = (p) => ({
    total: num(p?.total),
    used: num(p?.used),
    remaining: num(p?.remaining),
  });
  return vendorOk(host, {
    region,
    plan: pot(body.userQuota),
    addOn: pot(body.addOnQuota),
    quotaExceeded: body.isQuotaExceeded === true,
    resetsAt: qoderResetsAt(host, body.expiresAt),
  });
}
// credits.ts checkAccountHealth：GET /api/v3/user/status，whitelistStatus 四态解释。
async function checkAccountHealth(host, accountId) {
  const session = await loadSession(host, accountId);
  const region = PLUGIN_SLOT;
  if (!session) {
    return { region, authorized: false, usable: false, reason: "no session", hint: loginHintText(accountId, region) };
  }
  const cred = await requireUsableSession(host, accountId);
  const eps = await endpointsOf(host, region);
  const ua = await userAgentOf(host);
  const r = await host.http.fetch(`${eps.openapi}/api/v3/user/status`, {
    headers: openapiHeaders(host, session, cred.accessToken, ua),
  });
  const text = respText(r);
  if (!respOk(r)) {
    const fb = parseJson(text);
    const code = fb?.errorCode ?? fb?.code ?? `HTTP ${respStatus(r)}`;
    try {
      host.log?.warn?.(`[UPSTREAM] Qoder 账号状态 ${respStatus(r)}：${text.slice(0, 300)}`);
    } catch {}
    return {
      region,
      authorized: false,
      usable: false,
      reason: `status check failed (${code})`,
      hint: `Qoder 账号状态查询失败（${code}）。`,
    };
  }
  const body = parseJson(text) ?? {};
  const userId = typeof body.id === "string" ? body.id : undefined;
  const whitelistStatus = typeof body.whitelistStatus === "string" ? body.whitelistStatus : undefined;
  const userType = typeof body.userType === "string" ? body.userType : undefined;
  if (!userId) {
    return {
      region,
      authorized: false,
      usable: false,
      reason: "login expired",
      // TS 这里 clearHint(sessionId(region)) 传错了 region（见偏离条14），插件拼对键名。
      hint: `登录已失效，账号行 ${sessionKey(accountId)} 需要重新登录。`,
    };
  }
  if (whitelistStatus === "NoIpPermission") {
    return {
      region,
      authorized: false,
      usable: false,
      whitelistStatus,
      userId,
      userType,
      reason: "the account may not be used from this IP",
      hint: "Qoder 拒绝了当前出口 IP（NoIpPermission）。请更换出口后重试。",
    };
  }
  if (whitelistStatus === "AppDisable") {
    return { region, authorized: false, usable: false, whitelistStatus, userId, userType, reason: "the app is disabled for this account" };
  }
  if (whitelistStatus === "LoginExpire") {
    return {
      region,
      authorized: false,
      usable: false,
      whitelistStatus,
      userId,
      userType,
      reason: "login expired",
      hint: `登录已过期，账号行 ${sessionKey(accountId)} 需要重新登录。`,
    };
  }
  return { region, authorized: true, usable: true, whitelistStatus, userId, userType };
}

// health 钩子（TS health.ts：account + credits probe 同轮；形状 {account, credits, quota}）。
function makeProbe(state, message, extra = {}) {
  return { state, views: extra.views ?? [], recoverAt: extra.recoverAt ?? null, message };
}

// quotaProbe 钩子（TS kind.ts qoderQuotas/outOfCredits 的平移，统一形状 §3.1）。
// health 退役：老 health 导出删除，额度面走 quotaProbe；account/whitelist 格不进额度面。
// health 钩子（TS health.ts：account + credits probe 同轮；形状 {account, credits, quota}）。
export async function health(accountRef) {
  const host = currentHost();
  const accountId = String(accountRef?.accountId ?? accountRef?.id ?? "qoder");
  const missingCell = () => ({ account: undefined, credits: null, quota: vendorMissing(host ?? { now: () => Date.now() }) });
  if (!host?.http?.fetch) return missingCell();
  let account;
  try {
    account = await checkAccountHealth(host, accountId);
  } catch (e) {
    const session = await loadSession(host, accountId);
    account = { region: PLUGIN_SLOT, usable: false, reason: e instanceof Error ? e.message : String(e) };
  }
  const probe = await fetchQoderCredits(host, accountId);
  return {
    account,
    credits: probe.state === "ok" ? probe.value : null,
    quota: probe,
  };
}

export async function quotaProbe(accountRef) {
  const host = currentHost();
  const accountId = String(accountRef?.accountId ?? accountRef?.id ?? "qoder");
  if (!host?.http?.fetch) return makeProbe("unknown", "宿主未绑定 host，无法查询 Qoder 额度");
  const probe = await fetchQoderCredits(host, accountId);
  if (probe.state === "missing") return makeProbe("missing", "还没有登录 Qoder，无法查询额度");
  if (probe.state === "unauthorized") return makeProbe("unauthorized", probe.message);
  if (probe.state === "failed") return makeProbe("unknown", `未能查询 Qoder 额度：${probe.message}`);
  const value = probe.value;
  // 平台旗 quotaExceeded → no_quota，无数字。
  if (value.quotaExceeded) {
    return makeProbe("no_quota", "Qoder 额度已用尽（平台 quotaExceeded）");
  }
  const plan = value.plan ?? { total: 0, used: 0, remaining: 0 };
  const addOn = value.addOn ?? { total: 0, used: 0, remaining: 0 };
  const lots = [
    { id: "qoder-plan", sourceLabel: "套餐额度", remaining: plan.remaining, expiresAt: 0, status: plan.remaining > 0 ? "可用" : "已用尽" },
    { id: "qoder-addon", sourceLabel: "加油包", remaining: addOn.remaining, expiresAt: 0, status: addOn.remaining > 0 ? "可用" : "已用尽" },
  ];
  const balance = {
    available: plan.remaining + addOn.remaining,
    total: plan.total + addOn.total,
    used: plan.used + addOn.used,
    unit: "credits",
    lots,
    nextExpiryAt: 0,
    expiring: 0,
    note: "Qoder 套餐额度 + 加油包",
  };
  return makeProbe("ok", "Qoder 额度已取到", { views: [{ balance }] });
}

// credential 钩子（TS credential.ts：test 问账号状态；refresh 只读会话不换令牌）。
export const credential = {
  async test(accountRef) {
    const host = currentHost();
    if (!host) throw new QoderError("宿主未绑定 host，无法读取会话", "config", 500);
    const accountId = String(accountRef?.accountId ?? accountRef?.id ?? "qoder");
    const acc = await checkAccountHealth(host, accountId);
    return acc.usable
      ? { ok: true, message: `账号可用（${acc.whitelistStatus ?? "PASS"}）` }
      : { ok: false, message: acc.reason || acc.hint || "账号不可用" };
  },
  async refresh(accountRef) {
    const host = currentHost();
    if (!host) throw new QoderError("宿主未绑定 host，无法读取会话", "config", 500);
    const accountId = String(accountRef?.accountId ?? accountRef?.id ?? "qoder");
    const session = await loadSession(host, accountId);
    if (!session) return { ok: false, message: "未登录，请在面板上登录一次", generation: 0 };
    return { ok: true, message: `会话由服务定时刷新（第 ${num(session.generation)} 代）`, generation: num(session.generation) };
  },
};

// refreshSession（TS auth/refresh.ts kind.refresh 的插件面导出，见偏离条9）：
// 到了 REFRESH_BUFFER_MS 临期才换，没到原样返回会话；401/403 视为被拒。
// 返回会话记录（新换的或原样）。宿主调度层接线后才可达。
export async function refreshSession(accountRef) {
  const host = currentHost();
  if (!host?.http?.fetch) throw new QoderError("宿主未提供 host.http.fetch，无法刷新会话", "config", 500);
  const accountId = typeof accountRef === "string" ? accountRef : String(accountRef?.accountId ?? accountRef?.id ?? "qoder");
  const session = await loadSession(host, accountId);
  if (!session) throw new QoderError(loginHintText(accountId), "auth", 503);
  const bufferMs = await cfgNumber(host, "QODER_REFRESH_BUFFER_MS", REFRESH_BUFFER_MS_DEFAULT);
  if (num(session.expiresAtMs) - nowOf(host) > bufferMs) return session;
  const region = PLUGIN_SLOT;
  const eps = await endpointsOf(host, region);
  const ua = await userAgentOf(host);
  const mf = await machineFieldsOf(host, accountId, session);
  const r = await host.http.fetch(`${eps.openapi}/api/v1/deviceToken/refresh`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": ua,
      Authorization: `Bearer ${session.accessToken}`,
    },
    body: JSON.stringify({ refresh_token: session.refreshToken, ...mf }),
  });
  const fb = parseJson(respText(r));
  const ok = respStatus(r) === 200;
  if (!ok) {
    const code = fb?.errorCode ?? fb?.code ?? fb?.message ?? `HTTP ${respStatus(r)}`;
    const refused = respStatus(r) === 401 || respStatus(r) === 403;
    throw new QoderError(
      `Qoder 拒绝了刷新（${code}）。`,
      refused
        ? `刷新时 token 会轮换，一份 session 同一时间只能有一个持有者去刷新；恢复办法是重新登录（账号行 ${sessionKey(accountId)}）。`
        : `Qoder 刷新失败（${code}）。`,
      502
    );
  }
  const next = parseGrant(host, fb, session);
  await saveSession(host, next, accountId);
  return next;
}

// ---------------------------------------------------------------------------
// 模型目录（TS models.ts 的平移，无状态 catalogRefresh 钩子）
// ---------------------------------------------------------------------------
function modelsForRegion(region) {
  if (regionKeyOf(region) === "cn") return QODER_MODELS.filter((m) => !CN_UNAVAILABLE.has(m.id));
  return QODER_MODELS;
}
function qoderCreditsOf(multiplier) {
  if (!multiplier) return 0;
  const n = Number(String(multiplier).replace(/[×x]/g, "").trim());
  return Number.isFinite(n) ? n : 0;
}
// 无状态 catalogRefresh：静态代码目录，按平台上下文返回完整 CatalogModel 数组。
export async function catalogRefresh(accountRef, opts) {
  void opts;
  const region = platformSlotOf(currentHost(), accountRef);
  return modelsForRegion(region).map((m) => ({
    id: m.id,
    displayName: m.name,
    reasoning: m.reasoning,
    toolCall: true,
    ...(m.context !== undefined ? { contextWindow: m.context } : {}),
    maxOutputTokens: m.maxOutput,
    ...(m.kind === "tier" ? { effortOptions: [...QODER_EFFORTS] } : {}),
    ...(m.backend ? { backend: m.backend } : {}),
    credits: qoderCreditsOf(m.multiplier),
    ...(qoderCreditsOf(m.multiplier) > 0
      ? { billing: { mode: "multiplier", credits: qoderCreditsOf(m.multiplier) } }
      : {}),
    modalitiesInput: ["text"],
    modalitiesOutput: ["text"],
  }));
}
// effort→tier 映射（models.ts effortTiers：配置覆写逐对合并；cn 一律 auto）。
async function effortTiersOf(host) {
  const raw = await cfgString(host, "QODER_EFFORT_TIERS", "");
  const map = { ...DEFAULT_EFFORT_TIERS };
  if (raw.trim()) {
    for (const pair of raw.split(",")) {
      const [effort, tier] = pair.split("=").map((s) => s?.trim());
      if (effort && tier) map[effort.toLowerCase()] = tier;
    }
  }
  return map;
}
// resolveModelRoute（models.ts）：认识的 id 给 {model, key}；tier 条目把 effort 翻成 tier（cn 恒 auto）；
// 不认识的 id 原样透传 key（网关自己拒，见 deliver/convert.ts 注释）。
async function resolveModelRouteOf(host, id, effort, region) {
  const known = QODER_MODELS.find((m) => m.id === id);
  if (!known) return { model: undefined, key: id };
  if (known.kind === "tier") {
    if (regionKeyOf(region) === "cn") return { model: known, key: known.key };
    const tiers = await effortTiersOf(host);
    const e = effort ? String(effort).toLowerCase() : "";
    return { model: known, key: e && tiers[e] ? tiers[e] : known.key };
  }
  return { model: known, key: known.key };
}
// effortOf（TS dialect/request.ts 的插件面平移）：off 拼写先赢（归 undefined）；
// 三槽位依次读 output_config.effort / effort / reasoning_effort（均小写归一）；
// 都没有则 thinking budget 折算等级。body 取 req.body ?? req（宿主已转目标面时在 body 上）。
function effortOfBody(body) {
  const b = isPlainObject(body) ? body : {};
  if (b.thinking?.type === "disabled") return undefined;
  const OFF = ["off", "disabled", "none"];
  const slots = [b.output_config?.effort, b.effort, b.reasoning_effort];
  if (slots.some((v) => typeof v === "string" && OFF.includes(v.trim().toLowerCase()))) return undefined;
  for (const v of slots) {
    if (typeof v === "string" && v.trim()) return v.trim().toLowerCase();
  }
  const budget = b.thinking?.budget_tokens ?? b.thinking_budget_tokens ?? b.thinking_budget;
  if (typeof budget === "number" && budget > 0) {
    if (budget <= 2048) return "low";
    if (budget <= 8192) return "medium";
    if (budget <= 16384) return "high";
    return "max";
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// COSY 请求面（TS legacy/request.ts 的平移；签名两步走 crypto 门，见偏离条2）
// ---------------------------------------------------------------------------
const BLANK_RESPONSE_META = {
  is_input_modification: false,
  is_rewrite_title: false,
  user_input: "",
  response_rewrite: false,
  tool_call: null,
  tool_calls: [],
  finish_reason: null,
  function: "",
  action: "",
  client_error: null,
  is_web_call: false,
  web_call_info: [],
};
// legacy/request.ts buildLegacyBody：target 面是 OpenAI messages（宿主已转好）。
// 只抽文本面（legacy 协议只带文本），tool 轮次靠 response_meta 传递。
function buildLegacyBody(host, req) {
  const messages = Array.isArray(req.messages) ? req.messages : [];
  const tools = Array.isArray(req.tools) ? req.tools : undefined;
  const textOf = (content) => {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .map((part) => {
          if (typeof part === "string") return part;
          const item = part && typeof part === "object" ? part : null;
          return item?.text ?? item?.content ?? "";
        })
        .filter(Boolean)
        .join("\n");
    }
    return content == null ? "" : JSON.stringify(content);
  };
  const last = messages.length ? messages[messages.length - 1] : undefined;
  const text = String(last?.content ?? "");
  const system = messages.find((m) => m.role === "system");
  const userMessages = messages.filter((m) => m.role !== "system");
  const callsById = new Map();
  for (const m of userMessages) {
    for (const call of m.tool_calls ?? []) {
      if (call?.id) callsById.set(call.id, call);
    }
  }
  const now = nowOf(host);
  return {
    request_id: uuidOf(host),
    request_set_id: uuidOf(host),
    chat_record_id: uuidOf(host),
    stream: true,
    chat_task: "FREE_INPUT",
    chat_context: {
      chatPrompt: "",
      extra: {
        context: [],
        modelConfig: { is_reasoning: Boolean(req.reasoning), key: req.modelKey },
        originalContent: { type: "text", text },
      },
      features: [],
      imageUrls: null,
      text: { type: "text", text },
    },
    image_urls: null,
    is_reply: true,
    is_retry: false,
    session_id: uuidOf(host),
    code_language: "",
    source: 1,
    version: "3",
    chat_prompt: "",
    parameters: { max_tokens: QODER_CLIENT_MAX_TOKENS },
    aliyun_user_type: "personal_standard",
    session_type: "qodercli",
    agent_id: "agent_common",
    task_id: "common",
    model_config: {
      key: req.modelKey,
      display_name: req.displayName,
      model: "",
      format: "openai",
      is_vl: false,
      is_reasoning: Boolean(req.reasoning),
      api_key: "",
      url: "",
      source: "system",
      max_input_tokens: req.contextWindow ?? 180000,
    },
    messages: [
      ...(system
        ? [
            {
              role: "system",
              content: String(system.content ?? ""),
              response_meta: { ...BLANK_RESPONSE_META },
              reasoning_content_signature: "",
            },
          ]
        : []),
      ...userMessages.map((m) => {
        const role = m.role === "assistant" ? "assistant" : "user";
        if (m.role === "tool") {
          const call = callsById.get(String(m.tool_call_id ?? ""));
          const answer = textOf(m.content);
          return {
            role: "user",
            content: answer,
            response_meta: {
              ...BLANK_RESPONSE_META,
              tool_call: {
                id: m.tool_call_id ?? "",
                type: "function",
                function: call?.function ?? { name: "", arguments: "" },
                content: answer,
              },
            },
            reasoning_content_signature: "",
          };
        }
        const toolCalls = m.tool_calls ?? [];
        return {
          role,
          content: textOf(m.content),
          response_meta: {
            ...BLANK_RESPONSE_META,
            ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
          },
          reasoning_content_signature: "",
        };
      }),
    ],
    tools: tools ?? [],
    business: {
      product: "cli",
      version: COSY_VERSION,
      type: "agent",
      id: uuidOf(host),
      name: "hi",
      begin_at: now,
      stage: "start",
    },
  };
}
// buildSession（legacy/request.ts）：身份 JSON 进 AES，temp_key 进 RSA；机器三件套取已存会话。
async function buildLegacySession(host, accountId, session) {
  const uid = session?.userId ?? "";
  const identity = {
    name: await cfgString(host, "QODER_ACCOUNT_NAME", ""),
    aid: uid,
    uid,
    yx_uid: "",
    organization_id: "",
    organization_name: "",
    user_type: await cfgString(host, "QODER_USER_TYPE", "personal_professional_trial"),
    security_oauth_token: session?.accessToken ?? "",
    refresh_token: session?.refreshToken ?? "",
  };
  // TS temp_key：16 个 ASCII 字节（uuid 去横线前 16 字符）。
  const tempKey = uuidOf(host).replace(/-/g, "").slice(0, 16);
  const cosyKey = await rsaEncryptBase64(host, SERVER_PUBLIC_KEY, tempKey);
  const info = await aesEncryptBase64(host, tempKey, tempKey, JSON.stringify(identity));
  const machine = session
    ? { id: session.machineId, token: session.machineToken, type: session.machineType }
    : newMachineIdentityOf(host);
  return { tempKey, cosyKey, info, identity, machineId: machine.id, machineToken: machine.token, machineType: machine.type };
}
function buildPayloadB64(host, info) {
  // legacy/request.ts buildPayloadB64：五格按 key 排序后 JSON → 标准 base64。
  const payload = {
    cosyVersion: COSY_VERSION,
    ideVersion: "",
    info,
    requestId: uuidOf(host),
    version: "v1",
  };
  const sorted = {};
  for (const key of Object.keys(payload).sort()) sorted[key] = payload[key];
  return bytesToBase64(utf8Bytes(JSON.stringify(sorted)));
}
async function legacyHeaders(host, session, fullUrl, body) {
  // legacy/request.ts legacyHeaders：路径签 /algo 之后的部分，date 秒。
  let path = LEGACY_PATH;
  try {
    path = new URL(fullUrl).pathname;
  } catch {}
  const pathForSignature = path.startsWith("/algo") ? path.slice("/algo".length) : path;
  const payloadB64 = buildPayloadB64(host, session.info);
  const date = String(Math.floor(nowOf(host) / 1000));
  const signature = await md5Of(host, `${payloadB64}\n${session.cosyKey}\n${date}\n${body}\n${pathForSignature}`);
  return {
    "cosy-data-policy": "AGREE",
    "content-type": "application/json",
    "cosy-machinetype": session.machineType,
    "cosy-clienttype": "5",
    "cosy-date": date,
    "cosy-user": session.identity.uid,
    "cosy-key": session.cosyKey,
    accept: "text/event-stream",
    "cosy-clientip": "169.254.198.161",
    authorization: `Bearer COSY.${payloadB64}.${signature}`,
    "accept-encoding": "identity",
    "cosy-version": COSY_VERSION,
    "cosy-machineid": session.machineId,
    "cosy-machinetoken": session.machineToken,
    "login-version": "v2",
    "user-agent": "Go-http-client/2.0",
    "cache-control": "no-cache",
  };
}

// ---------------------------------------------------------------------------
// 帧面：COSY 私有 SSE 解包（TS legacy/frames.ts）+ 队列/无额度判定（deliver/legacy.ts、queue.ts）
// ---------------------------------------------------------------------------
// parseLimitError（queue.ts）：外层 message 是 JSON 字符串时再解一层。
function parseLimitError(text) {
  const outer = parseJson(text);
  if (!outer || typeof outer !== "object") return undefined;
  let inner = outer;
  if (typeof outer.message === "string") {
    const parsed = parseJson(outer.message);
    if (parsed && typeof parsed === "object") inner = parsed;
  }
  const message = typeof inner?.message === "string" ? inner.message : outer.message;
  const retryAfterSec =
    typeof inner?.retryAfterSeconds === "number"
      ? inner.retryAfterSeconds
      : typeof inner?.waitTime === "number"
        ? inner.waitTime
        : undefined;
  return {
    message: message ?? String(text).slice(0, 200),
    ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
    ...(inner?.isQueued !== undefined ? { queued: Boolean(inner.isQueued) } : {}),
  };
}
// saysQueued（deliver/legacy.ts）：双层都看 isQueued/subCode；结构判据，不扫正文字面。
function saysQueued(text) {
  const outer = parseJsonObject(text);
  if (!outer) return false;
  const nested = typeof outer.message === "string" ? parseJsonObject(outer.message) : undefined;
  const inner = nested ?? outer;
  if (inner.isQueued === true || outer.isQueued === true) return true;
  return inner.subCode === "RESOURCE_LIMIT" || outer.subCode === "RESOURCE_LIMIT";
}
// isNoCreditRefusal（deliver/legacy.ts）：403 + pricing 链接即没额度（两处共用此一判）。
function isNoCreditRefusal(error) {
  return error.status === 403 && /pricing/i.test(error.message ?? "");
}
// isRetryableLegacy（deliver/legacy.ts）：只看结构。没额度先行排除（排多久也排不上）。
function isRetryableLegacy(error) {
  if (isNoCreditRefusal(error)) return false;
  if (error.status === 429 || error.code === "provider_error") return true;
  if (error.code === "10605") return true;
  return saysQueued(error.message ?? "");
}
// legacyWaitMs（deliver/legacy.ts）：上游秒数优先，没有用配置的 fallback；夹 [0, 60000]。
function legacyWaitMs(error, fallbackMs) {
  const asked = parseLimitError(error.message ?? "")?.retryAfterSec;
  const waitMs = typeof asked === "number" && Number.isFinite(asked) ? asked * 1000 : fallbackMs;
  return Math.min(Math.max(waitMs, 0), LEGACY_MAX_WAIT_MS);
}
// queueSeconds（deliver/legacy.ts）：没有秒数就用上限（宁可报大，别给假希望）。
function queueSecondsOf(error) {
  const asked = parseLimitError(error.message ?? "")?.retryAfterSec;
  const maxSec = LEGACY_MAX_WAIT_MS / 1000;
  const seconds = typeof asked === "number" && Number.isFinite(asked) ? Math.round(asked) : maxSec;
  return Math.min(Math.max(seconds, 1), maxSec);
}
// 解一帧 COSY 文本。帧形态（frames.ts）：
//   data:{"headers":…,"body":"<json string>",…}，外层带 statusCodeValue/statusCode/code。
//   宿主已剥 data: 前缀时帧是裸 JSON 行；本函数两形态都认（剥前缀幂等）。
// 返回 {chunk} | {error:{code,message,status,text}} | null（跳过）。
function unwrapLegacyFrame(frameText) {
  let payload = String(frameText ?? "").trim();
  if (!payload || payload === "[DONE]") return null;
  if (payload.startsWith("data:")) payload = payload.slice(5).trim();
  if (!payload || payload === "[DONE]") return null;
  const outer = parseJson(payload);
  if (!isPlainObject(outer)) return null;
  const status =
    typeof outer.statusCodeValue === "number"
      ? outer.statusCodeValue
      : typeof outer.statusCode === "number"
        ? outer.statusCode
        : undefined;
  if (outer.code || (typeof status === "number" && status >= 400)) {
    let detail = outer;
    if (typeof outer.body === "string") {
      const parsed = parseJson(outer.body);
      if (parsed && typeof parsed === "object") detail = parsed;
    }
    return {
      error: {
        code: detail.code ?? outer.code,
        message: detail.message ?? outer.message,
        status,
        // 上游这一帧自己的正文（信封 body 或原帧），供宿主回客户端（帧文本口径同 TS）。
        text: typeof outer.body === "string" ? outer.body : payload,
      },
    };
  }
  let inner = outer.body;
  if (typeof inner === "string") {
    inner = parseJson(inner);
    if (!inner) return null;
  }
  if (inner && typeof inner === "object") {
    if (inner.error) {
      return { error: { code: inner.error.code ?? inner.error.type, message: inner.error.message } };
    }
    return { chunk: inner };
  }
  return null;
}
// 帧内错误 → 错误信封（deliver/legacy.ts legacyError 的插件面）：
// no-credit 走固定 402/usage_limit_error；其余 client 面 503（上游 5xx 时 502）。
// 抹洗归宿主（偏离条13）：Text 放原文并截断 300（scrubForClient 同口径的长度面）。
function legacyErrorEvent(error) {
  if (isNoCreditRefusal(error)) {
    return {
      Kind: K.Error,
      Text: "Qoder 的额度已用尽（套餐与加购额度均无）。请充值，或等额度重置后重试。",
      Code: "usage_limit_error",
      Status: 402,
    };
  }
  const status = error.status && error.status >= 500 ? 502 : 503;
  return {
    Kind: K.Error,
    Text: `${String(error.message ?? "upstream failed").slice(0, 300)}${error.status ? ` (HTTP ${error.status})` : ""}`,
    Code: String(error.code ?? "legacy_upstream_error"),
    Status: status,
  };
}
// 排队用尽（deliver/legacy.ts queueExhausted 的插件面）：429 是网关替客户端说的
// （QueuedError 口径），Code="queued" 让宿主分清这是「模型没排上」不是账号坏了。
function queuedErrorEvent(error) {
  return {
    Kind: K.Error,
    Text: QUEUE_HINT,
    Code: "queued",
    Status: 429,
  };
}

// ---------------------------------------------------------------------------
// OpenAI chunk → ir 事件译法（与 go dialect/chat.go 流式译法对齐）
// ---------------------------------------------------------------------------
function decodeChatUsage(u) {
  const o = isPlainObject(u) ? u : {};
  const usage = {
    Input: num(o.prompt_tokens),
    Output: num(o.completion_tokens),
  };
  const cacheRead =
    num(o.prompt_tokens_details?.cached_tokens) ||
    num(o.prompt_cache_hit_tokens) ||
    num(o.cache_read_input_tokens);
  if (cacheRead) usage.CacheRead = cacheRead;
  usage.CacheWrite = num(o.cache_creation_input_tokens);
  const reasoning =
    num(o.completion_tokens_details?.reasoning_tokens) || num(o.prompt_tokens_details?.reasoning_tokens);
  if (reasoning) usage.Reasoning = reasoning;
  return usage;
}
function normalizeChatFinish(f) {
  // chat.go normalizeChatFinish 同款。
  switch (f) {
    case "tool_calls": return "tool";
    case "content_filter": return "filter";
    case "length": return "length";
    case "stop": case "": return "stop";
    default: return f;
  }
}
function newStreamState() {
  return { started: false, stopped: false, usageSent: false, pendingTool: null, thinkStarted: false };
}
// 译一个已解包的 OpenAI chunk 为 0..n 个 ir 事件（chat.go DecodeStream 的同形实现）。
// state.pendingTool 记 {id,name} 供后续只带 args 的分片补名（chat.go 同口径）。
function translateChunk(state, chunk, emit) {
  if (!isPlainObject(chunk)) return;
  if (!state.started) {
    emit({ Kind: K.Start, MsgID: strField(chunk, "id"), Model: strField(chunk, "model") });
    state.started = true;
  }
  const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
  for (const choice of choices) {
    if (!isPlainObject(choice)) continue;
    const delta = isPlainObject(choice.delta) ? choice.delta : isPlainObject(choice.message) ? choice.message : {};
    const rc = strField(delta, "reasoning_content");
    if (rc) {
      if (!state.thinkStarted) {
        emit({ Kind: K.ThinkStart, ID: "" });
        state.thinkStarted = true;
      }
      emit({ Kind: K.Think, Text: rc });
    }
    const ctext = strField(delta, "content");
    if (ctext) emit({ Kind: K.Text, Text: ctext });
    const calls = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
    for (const call of calls) {
      if (!isPlainObject(call)) continue;
      const id = strField(call, "id");
      let name = "";
      let args = "";
      if (isPlainObject(call.function)) {
        name = strField(call.function, "name");
        const a = call.function.arguments;
        args = typeof a === "string" ? a : a == null ? "" : JSON.stringify(a);
        if (!name && state.pendingTool) name = state.pendingTool.name;
      }
      if (id || name) {
        if (!state.pendingTool || state.pendingTool.id !== id) {
          if (id) emit({ Kind: K.ToolStart, ID: id, Name: name });
          state.pendingTool = { id, name };
        }
      }
      if (args) emit({ Kind: K.ToolArgs, ID: id, Name: name, Text: args });
    }
    const fr = strField(choice, "finish_reason");
    if (fr && !state.stopped) {
      emit({ Kind: K.Stop, Stop: normalizeChatFinish(fr) });
      state.stopped = true;
    }
  }
  const u = chunk.usage;
  if (isPlainObject(u) && !state.usageSent && Object.keys(u).length > 0) {
    // chat.go：空 {} 不算答复；带任一计数键才出 usage。
    if ("prompt_tokens" in u || "input_tokens" in u || "total_tokens" in u) {
      emit({ Kind: K.Usage, Usage: decodeChatUsage(u) });
      state.usageSent = true;
    }
  }
}
// collectOpenAIChunks 的插件面（deliver/convert.ts 非流式路径）：
// TS 是把整条 chunk 流攒成一个 chat.completion 再喂 deliverJson；本插件面在宿主
// 已归一为 ir 事件，故等价物是把同一批事件整批 emit——顺序与 TS 的攒法逐字对应
// （content 先攒、tool_calls 按 index 排）。业务错误信封（200 带错误正文）同 TS 抛错口径。
function isBusinessErrorEnvelope(chunk) {
  // convert.ts collectOpenAIChunks 的判据面（lib/upstream/status.ts isBusinessErrorEnvelope）：
  // chunk 不是 completion 形状且带业务码/msg。只认最小面：无 choices 且（code 或 msg/message 像业务码）。
  if (!isPlainObject(chunk)) return false;
  if (Array.isArray(chunk.choices) && chunk.choices.length) return false;
  const code = chunk.code ?? chunk.errorCode ?? chunk.statusCode;
  const said = chunk.msg ?? chunk.message;
  return (code !== undefined && code !== null) || typeof said === "string" && typeof chunk.error === "object";
}
function businessErrorOf(chunk) {
  const code = chunk?.code ?? chunk?.errorCode ?? 0;
  const said = typeof chunk?.msg === "string" ? chunk.msg : typeof chunk?.message === "string" ? chunk.message : "";
  return { code: num(code), message: said };
}

// forwardStream(req, frame, emit)：宿主逐帧喂同一 req（strm.go：同 req 值每帧复用引用）。
// 译法状态按 req 对象身份存（WeakMap）；req 不是对象时用模块单例回退（单流串行调用下等价）。
const streamStates = new WeakMap();
let fallbackStreamState = null;
export function forwardStream(req, frame, emit) {
  const host = currentHost();
  const emitFn = typeof emit === "function" ? emit : host?.stream?.emit;
  if (typeof emitFn !== "function") throw new QoderError("forwardStream 缺 emit 面", "config", 500);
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
  const unwrapped = unwrapLegacyFrame(frame);
  if (!unwrapped) return;
  if (unwrapped.error) {
    // 流中途的错误帧（frames.ts 语义）：尚不可重试（已开始的流）→ legacyError 口径；
    // 排队帧在此面也只能交宿主（队列等待面在 forward() 整请求面，见条10/12）。
    if (isRetryableLegacy(unwrapped.error)) emitFn(queuedErrorEvent(unwrapped.error));
    else emitFn(legacyErrorEvent(unwrapped.error));
    return;
  }
  translateChunk(state, unwrapped.chunk, emitFn);
}
// 测试/单帧调用辅助：以全新状态译一帧（宿主桩与离线对照用，不在热路径）。
export function __translateFrame(frameText, emit) {
  const state = newStreamState();
  const emitFn = typeof emit === "function" ? emit : () => {};
  const unwrapped = unwrapLegacyFrame(frameText);
  if (!unwrapped) return;
  if (unwrapped.error) {
    if (isRetryableLegacy(unwrapped.error)) emitFn(queuedErrorEvent(unwrapped.error));
    else emitFn(legacyErrorEvent(unwrapped.error));
    return;
  }
  translateChunk(state, unwrapped.chunk, emitFn);
}

// ---------------------------------------------------------------------------
// 整请求交付（forward(req, emit)）
// ---------------------------------------------------------------------------
function accountIdOfReq(req) {
  return String(
    req?.accountId ?? req?.account?.id ?? req?.accountRef?.id ?? req?.accountRef?.accountId ?? "qoder"
  );
}
// req 面组装（convert.ts toQoder 的插件面）：
//   model id = req.upstreamModel ?? req.model（宿主已路由）
//   messages/tools：req.body（OpenAI 目标面整包）优先，退 req.messages/req.tools，
//   最后 inputItems/items/input 兜底（纯数据面未组装时）；tools 同理。
//   effort 从原 req 读（output_config.effort 在转换时会被丢，见 convert.ts 头注）。
function buildOpenAiReq(req) {
  const src = isPlainObject(req?.body) ? req.body : req ?? {};
  const messages =
    (Array.isArray(src.messages) ? src.messages : null) ??
    (Array.isArray(req?.messages) ? req.messages : null) ??
    (Array.isArray(req?.inputItems) ? req.inputItems : null) ??
    (Array.isArray(req?.items) ? req.items : null) ??
    (Array.isArray(req?.input) ? req.input : []);
  const tools =
    (Array.isArray(src.tools) ? src.tools : undefined) ??
    (Array.isArray(req?.tools) ? req.tools : undefined);
  return { messages, tools };
}
// 解整段响应文本为帧清单（缓冲面）：按行拆，data: 前缀由 unwrapLegacyFrame 容忍剥离。
function framesOfText(text) {
  const out = [];
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const unwrapped = unwrapLegacyFrame(line);
    if (unwrapped) out.push(unwrapped);
  }
  return out;
}
// forward(req, emit)：整请求级交付（纯数据面）。
// req: {model, upstreamModel?, dialect?, stream, messages/inputItems, tools?,
//       accountId/accountRef, region?, body?（已是 OpenAI 目标面时透传基底）, effort?/output_config?/reasoning_effort?}
// 行为：路由模型 → 组 COSY 签名请求 → 发上游 → 译响应事件经 emit；队列排队按
// TS legacyWithRetry 在插件内等一次再打（等待面开关 QODER_SKIP_QUEUE_WAIT 保留，
// 见 legacyQueueWaitsOf）。返回 {status, upstreamMaxTokens, upstreamError?, queued?, retryAfterSec?}。
export async function forward(req, emit) {
  const host = currentHost();
  if (!host?.http?.fetch) throw new QoderError("宿主未提供 host.http.fetch，无法转发", "config", 500);
  const emitFn = typeof emit === "function" ? emit : null;
  const accountId = accountIdOfReq(req);
  const session = await requireUsableSession(host, accountId);
  const region = regionOfRef(host, req, session);
  const eps = await endpointsOf(host, region);
  const modelId = String(req?.upstreamModel ?? req?.model ?? "");
  const effort = effortOfBody(isPlainObject(req?.body) ? { ...req.body, ...req } : req);
  const { model, key: modelKey } = await resolveModelRouteOf(host, modelId, effort, region);
  const { messages, tools } = buildOpenAiReq(req);
  const legacyReq = {
    messages,
    tools,
    modelKey,
    displayName: model?.name ?? modelKey,
    reasoning: model?.reasoning ?? false,
    contextWindow: model?.context,
  };
  const url = `${eps.inferLegacy}?FetchKeys=llm_model_result&AgentId=agent_common&Encode=1`;
  const fallbackMs = await cfgNumber(host, "QODER_LEGACY_RETRY_MS", LEGACY_RETRY_MS_DEFAULT);
  // TS deliver/legacy.ts legacyQueueWaits：每次 forward 现读（热设置），不进模块常量。
  const queueWaitsNow = (await cfgFlag(host, "QODER_SKIP_QUEUE_WAIT", false)) ? 0 : LEGACY_QUEUE_WAITS;

  for (let attempt = 1; ; attempt++) {
    const legacySession = await buildLegacySession(host, accountId, session);
    const rawBody = JSON.stringify(buildLegacyBody(host, legacyReq));
    const encoded = qoderBase64Encode(utf8Bytes(rawBody));
    const headers = await legacyHeaders(host, legacySession, url, encoded);
    const res = await host.http.fetch(url, { method: "POST", headers, body: encoded });
    const status = respStatus(res);
    const text = respText(res);
    if (!respOk(res)) {
      // TS legacyChatCompletion：非 2xx 一律 AuthError(502) + 带上游 status/正文（抹洗归宿主）。
      try {
        host.log?.warn?.(`[upstream] Qoder 老协议上游 ${status}：${text.slice(0, 500)}`);
      } catch {}
      const rejection = {
        status,
        type: status === 401 ? "authentication_error" : status === 403 ? "permission_error" : status === 429 ? "rate_limit_error" : status >= 500 ? "api_error" : "api_error",
        message: `Qoder 老协议返回 ${status}：${text.slice(0, 300)}`,
        retryAfterMs: retryAfterMsOf(res?.headers, text),
        bodyText: String(text ?? ""),
        ...(status === 401 ? { refused: true } : {}),
      };
      if (emitFn) emitFn({ Kind: K.Error, Text: rejection.message, Code: rejection.type, Status: rejection.status });
      return { status, upstreamMaxTokens: QODER_CLIENT_MAX_TOKENS, upstreamError: rejection };
    }
    const frames = framesOfText(text);
    const first = frames[0];
    // 第一帧即排队错且还有等待次数：等上游给的秒数再打（TS legacyWithRetry attempt<=queueWaits）。
    if (first?.error && isRetryableLegacy(first.error) && attempt <= queueWaitsNow) {
      const waitMs = legacyWaitMs(first.error, fallbackMs);
      try {
        host.log?.warn?.(`[upstream] Qoder 老协议排队，等 ${waitMs}ms 后再试一次`);
      } catch {}
      await sleepOf(waitMs, host);
      continue;
    }
    // 排队用尽（等过一次、或开关跳过那一次）：交宿主（QueuedError 口径 429）。
    if (first?.error && isRetryableLegacy(first.error)) {
      if (queueWaitsNow === 0) {
        try {
          host.log?.warn?.("[upstream] Qoder 老协议排队，跳过那一次等待（QODER_SKIP_QUEUE_WAIT 开着）");
        } catch {}
      }
      const ev = queuedErrorEvent(first.error);
      if (emitFn) emitFn(ev);
      return {
        status: 429,
        upstreamMaxTokens: QODER_CLIENT_MAX_TOKENS,
        queued: true,
        retryAfterSec: queueSecondsOf(first.error),
        upstreamError: ev,
      };
    }
    if (first?.error) {
      const ev = legacyErrorEvent(first.error);
      if (emitFn) emitFn(ev);
      return { status, upstreamMaxTokens: QODER_CLIENT_MAX_TOKENS, upstreamError: ev };
    }
    // 正常帧序列：流式逐帧译；非流式同批译完整事件（collect 等价面）。
    if (emitFn) {
      const state = newStreamState();
      if (!req?.stream) {
        // collectOpenAIChunks 的业务错误信封检查（200 回一个错、正文只有业务码）。
        for (const f of frames) {
          if (f.chunk && isBusinessErrorEnvelope(f.chunk)) {
            const b = businessErrorOf(f.chunk);
            const ev = {
              Kind: K.Error,
              Text: `upstream rejected the request (${b.code})${b.message ? `：${b.message.slice(0, 300)}` : ""}`,
              Code: String(b.code),
              Status: 502,
            };
            emitFn(ev);
            return { status, upstreamMaxTokens: QODER_CLIENT_MAX_TOKENS, upstreamError: ev };
          }
        }
      }
      for (const f of frames) {
        if (f.chunk) translateChunk(state, f.chunk, emitFn);
        else if (f.error) {
          emitFn(isRetryableLegacy(f.error) ? queuedErrorEvent(f.error) : legacyErrorEvent(f.error));
        }
      }
    }
    return { status, upstreamMaxTokens: QODER_CLIENT_MAX_TOKENS };
  }
}

// ---------------------------------------------------------------------------
// 设备登录（TS auth/device.ts + auth/login.ts 的平移）
// ---------------------------------------------------------------------------
// buildDeviceAuthorization：本地算挑战（上游没有 device code 端点）。
async function buildDeviceAuthorization(host, accountId, region) {
  const eps = await endpointsOf(host, region);
  const verifier = await randomVerifierOf(host);
  const challenge = await sha256Base64Url(host, verifier);
  const nonce = uuidOf(host);
  // 已知账号复用它的指纹（不给上游看一个新设备）；首登无账号 id，给新身份（device.ts 同判）。
  const existing = await deviceIdentityOf(host, accountId);
  const machine = existing ?? newMachineIdentityOf(host);
  const params = new URLSearchParams({
    challenge,
    challenge_method: "S256",
    nonce,
    machine_id: machine.machineId,
    client_id: CLIENT_ID,
  });
  params.set("machine_token", machine.machineToken);
  const pollTimeoutMs = await cfgNumber(host, "QODER_POLL_TIMEOUT_MS", POLL_TIMEOUT_MS_DEFAULT);
  return {
    verifier,
    challenge,
    nonce,
    machineId: machine.machineId,
    machineToken: machine.machineToken,
    machineType: machine.machineType,
    authUrl: `${eps.site}/device/selectAccounts?${params.toString()}`,
    expiresAtMs: nowOf(host) + pollTimeoutMs,
  };
}
// pollDeviceTokenOnce：只答这一问，等待节奏归调用方。404 = 还没扫码（设计内等待）。
async function pollDeviceTokenOnce(host, auth, accountId) {
  const session = await loadSession(host, accountId);
  const region = regionOfRef(host, null, session);
  if (nowOf(host) >= num(auth.expiresAtMs)) {
    return { state: "expired", message: "授权超时，请重新发起登录。" };
  }
  const eps = await endpointsOf(host, region);
  const ua = await userAgentOf(host);
  const query = new URLSearchParams({ nonce: auth.nonce, verifier: auth.verifier, challenge_method: "S256" });
  const url = `${eps.openapi}/api/v1/deviceToken/poll?${query.toString()}`;
  let r;
  try {
    r = await host.http.fetch(url, { headers: { Accept: "application/json", "User-Agent": ua } });
  } catch {
    return { state: "pending" }; // 网络抖动：调用方再问
  }
  const status = respStatus(r);
  if (status === 404) return { state: "pending" };
  if (!respOk(r)) {
    const body = parseJson(respText(r));
    const code = body?.errorCode ?? body?.code ?? `HTTP ${status}`;
    return {
      state: "failed",
      code: `device poll failed (${code})`,
      message: `轮询授权结果被服务端拒绝（${code}）。`,
      httpStatus: 502,
    };
  }
  const body = parseJson(respText(r));
  if (body?.token) {
    const previous = {
      region,
      clientId: CLIENT_ID,
      machineId: auth.machineId,
      machineToken: auth.machineToken,
      machineType: auth.machineType,
    };
    return { state: "approved", session: parseGrant(host, body, previous) };
  }
  return { state: "pending" };
}
// loginFlow 三步（TS auth/login.ts qoderLoginFlow 的平移；commit 是唯一落库点）。
export const loginFlow = {
  method: "device",
  label: "qoder",
  timeoutMs: POLL_TIMEOUT_MS_DEFAULT,
  pollIntervalMs: POLL_INTERVAL_MS_DEFAULT,
  async begin(hostArg, ctx) {
    const host = resolveHostArg(hostArg);
    if (!host?.http?.fetch) throw new QoderError("宿主未提供 host.http.fetch，无法发起设备登录", "config", 500);
    const accountId = String(ctx?.accountId ?? ctx?.id ?? "qoder");
    const session = await loadSession(host, accountId);
    const region = regionOfRef(host, ctx, session);
    const auth = await buildDeviceAuthorization(host, accountId, region);
    return {
      method: "device",
      authorizationUrl: auth.authUrl,
      userCode: "",
      expiresAtMs: auth.expiresAtMs,
      message: "请在浏览器中打开上方链接，选择账号并完成授权，之后此处会自动显示为已登录。",
      // 半凭据原样携带（TS 同形状）：登录还等在面板里那段时间不落 store。
      state: { auth },
    };
  },
  async poll(hostArg, ctx, ticket) {
    const host = resolveHostArg(hostArg);
    if (!host?.http?.fetch) throw new QoderError("宿主未提供 host.http.fetch，无法轮询设备登录", "config", 500);
    const accountId = String(ctx?.accountId ?? ctx?.id ?? "qoder");
    const auth = ticket?.state?.auth;
    if (!auth || typeof auth !== "object") throw new QoderError("登录票据里没有 device 授权状态", "config", 500);
    const r = await pollDeviceTokenOnce(host, auth, accountId);
    if (r.state === "approved") return { state: "approved", session: r.session };
    if (r.state === "failed") return { state: "failed", message: r.message };
    if (r.state === "expired") return { state: "expired", message: r.message };
    return { state: "pending" };
  },
  async commit(hostArg, ctx, session) {
    const host = resolveHostArg(hostArg);
    if (!host?.store?.set) throw new QoderError("宿主未提供 host.store，无法保存会话", "config", 500);
    const accountId = String(ctx?.accountId ?? ctx?.id ?? "qoder");
    await saveSession(host, session, accountId);
    // TS commit 回 providerSecretId(accountId)（无后缀即 session 行键）。
    return sessionKey(accountId);
  },
};

// startup 面（TS session.ts qoderSession：ensure/describe）。§3 表形状 startup.ensure/describe。
// 两区是两个账号、两份会话，故逐账号判（TS 头注）。
export const startup = {
  async ensure(accountRef) {
    const host = currentHost();
    if (!host?.http?.fetch) throw new QoderError("宿主未绑定 host，无法确保会话", "config", 500);
    const accountId = String(typeof accountRef === "string" ? accountRef : accountRef?.accountId ?? accountRef?.id ?? "qoder");
    if ((await loadSession(host, accountId)) !== null) return "present";
    const session0 = await loadSession(host, accountId);
    const region = regionOfRef(host, accountRef, session0);
    const auth = await buildDeviceAuthorization(host, accountId, region);
    try {
      host.log?.info?.(
        `[qoder] startup login for ${accountId}: region ${region} client_id ${CLIENT_ID} open ${auth.authUrl} (waiting for approval)`
      );
    } catch {}
    const pollIntervalMs = await cfgNumber(host, "QODER_POLL_INTERVAL_MS", POLL_INTERVAL_MS_DEFAULT);
    const deadline = Math.min(num(auth.expiresAtMs), nowOf(host) + (await cfgNumber(host, "QODER_POLL_TIMEOUT_MS", POLL_TIMEOUT_MS_DEFAULT)));
    while (nowOf(host) < deadline) {
      const r = await pollDeviceTokenOnce(host, auth, accountId);
      if (r.state === "approved") {
        await saveSession(host, r.session, accountId);
        return "logged-in";
      }
      if (r.state === "failed") throw new QoderError(r.code, r.message, r.httpStatus ?? 502);
      if (r.state === "expired") throw new QoderError("expired_token", r.message, 503);
      await sleepOf(pollIntervalMs, host);
    }
    throw new QoderError("expired_token", "授权超时，请重新发起登录。", 503);
  },
  async describe(accountRef) {
    const host = currentHost();
    if (!host) throw new QoderError("宿主未绑定 host，无法读取会话", "config", 500);
    const accountId = String(typeof accountRef === "string" ? accountRef : accountRef?.accountId ?? accountRef?.id ?? "qoder");
    const status = await qoderStatusOf(host, accountId);
    return `expires in ${Math.round(Number(status.remainingSec ?? 0) / 60)} min`;
  },
};

// ---------------------------------------------------------------------------
// 签到（TS benefits.ts runQoderBenefits 的平移；§3 无钩子面，导出留宿主接线，见偏离条同 minimax 条12）
// ---------------------------------------------------------------------------
// 每个 campaign 最近一次试领过的窗口起点（秒）。进程重启最多多重试一次（平台回 replayed）。
const claimedWindows = new Map();
function claimHeaders(session) {
  // benefits.ts qoderClaimHeaders：Cosy-ClientType: 10 是开关（桌面端促销面）；
  // 不发机器头（实测定案：机器头不影响，半成品机器头才是最招风控的）。
  return {
    Accept: "application/json",
    Authorization: `Bearer ${session.accessToken}`,
    "User-Agent": "Qoder/claim",
    "Cosy-ClientType": "10",
  };
}
async function claimCall(host, session, path, method, region) {
  const eps = await endpointsOf(host, region);
  try {
    const init = { method, headers: claimHeaders(session) };
    if (method === "POST") init.body = "";
    const r = await host.http.fetch(`${eps.openapi}${path}`, init);
    const text = respText(r);
    let body = parseJson(text);
    if (body === null) body = text ? { raw: text.slice(0, 300) } : null;
    return { status: respStatus(r), body };
  } catch (e) {
    return { status: 0, body: { msg: e instanceof Error ? e.message : String(e) } };
  }
}
// shouldAttemptClaim（benefits.ts）：活动类型双认（CLAIM_BENEFIT/VIEW_DETAILS）、窗口内、
// CLAIMABLE 直领；CLAIMED 看窗口起点是否比上次试领的新。
function shouldAttemptClaim(row, nowSeconds, lastAttemptedWindowStart) {
  if (row.actionType !== "CLAIM_BENEFIT" && row.actionType !== "VIEW_DETAILS") return false;
  const start = typeof row.startAt === "number" ? row.startAt : 0;
  const end = typeof row.endAt === "number" ? row.endAt : 0;
  if (start && nowSeconds < start) return false;
  if (end && nowSeconds >= end) return false;
  if (row.claimStatus === "CLAIMABLE") return true;
  if (row.claimStatus === "CLAIMED") return start > lastAttemptedWindowStart;
  return false;
}
async function claimCampaignById(host, session, row, region, upstream) {
  const key = String(row.campaignKey ?? row.campaignId);
  const claim = await claimCall(host, session, `/sash/api/v1/me/campaigns/${row.campaignId}/claim`, "POST", region);
  const lines = [];
  if (claim.status >= 200 && claim.status < 300) {
    const granted = claim.body?.benefit;
    const amount = Number(granted?.amount ?? row.benefit?.amount ?? 0);
    const kind = granted?.kind ?? row.benefit?.kind ?? "";
    if (claim.body?.replayed === true) {
      lines.push(`活动「${key}」已经领过了`);
      return { credits: 0, lines, signedIn: row.actionType === "CLAIM_BENEFIT" };
    }
    if (amount > 0) {
      lines.push(`领活动「${key}」+${amount} ${kind}`);
      try {
        host.log?.info?.(`[BENEFITS] ${upstream}: claimed ${key} +${amount} ${kind}`);
      } catch {}
      return { credits: amount, lines, signedIn: true };
    }
    lines.push(`领活动「${key}」（没有积分）`);
    try {
      host.log?.info?.(`[BENEFITS] ${upstream}: claimed ${key} (no credits)`);
    } catch {}
    return { credits: 0, lines, signedIn: false };
  }
  const why = claim.body?.errorMessage ?? claim.body?.msg ?? claim.body?.message ?? `HTTP ${claim.status}`;
  lines.push(`领活动「${key}」失败：${why}`);
  try {
    host.log?.info?.(`[BENEFITS] ${upstream}: claim ${key} failed (HTTP ${claim.status}): ${why}`);
  } catch {}
  return { credits: 0, lines, signedIn: false };
}
async function claimAllCampaigns(host, session, rows, nowSeconds, region, upstream, hasDailyCampaign) {
  const lines = [];
  let credits = 0;
  let signedIn = false;
  for (const row of rows) {
    if (row.actionType !== "CLAIM_BENEFIT" && row.actionType !== "VIEW_DETAILS") continue;
    const key = String(row.campaignKey ?? row.campaignId);
    const startAt = typeof row.startAt === "number" ? row.startAt : 0;
    const windowKey = `${upstream}:${key}`;
    const lastAttempted = claimedWindows.get(windowKey) ?? 0;
    const triedThisWindow = claimedWindows.has(windowKey) && startAt <= lastAttempted;
    if (!shouldAttemptClaim(row, nowSeconds, lastAttempted)) {
      if (row.actionType === "CLAIM_BENEFIT" && row.claimStatus === "CLAIMED" && triedThisWindow) {
        signedIn = true;
      }
      if (row.claimStatus === "CLAIMED" && hasDailyCampaign) {
        lines.push(`活动「${key}」已领过`);
      }
      continue;
    }
    const outcome = await claimCampaignById(host, session, row, region, upstream);
    claimedWindows.set(windowKey, startAt);
    credits += outcome.credits;
    if (outcome.signedIn) signedIn = true;
    lines.push(...outcome.lines);
  }
  return { credits, lines, signedIn };
}
export async function benefits(accountRef) {
  const host = currentHost();
  const providerId = String(typeof accountRef === "string" ? accountRef : accountRef?.accountId ?? accountRef?.id ?? "qoder");
  const at = () => new Date(nowOf(host ?? currentHost())).toISOString();
  const session = host ? await loadSession(host, providerId) : null;
  if (!session) {
    return { upstream: providerId, ok: false, credits: 0, report: ["未找到 Qoder 登录态"], at: at() };
  }
  if (!host?.http?.fetch) {
    return { upstream: providerId, ok: false, credits: 0, report: ["宿主未提供 host.http.fetch"], at: at() };
  }
  const region = PLUGIN_SLOT;
  const report = [];
  let credits = 0;
  let signedIn = false;
  // 每日签到在 global 区走另一宿主（浏览器 cookie 面），活动列表拿不到它的状态：
  // 「没法确认」≠「没有签到」——statusUnavailable 如实上报（benefits.ts 同）。
  let statusUnavailable = false;
  try {
    const campaigns = await claimCall(host, session, "/sash/api/v1/me/campaigns", "GET", region);
    if (campaigns.status !== 200) {
      report.push(`查活动失败（HTTP ${campaigns.status}）`);
      return { upstream: providerId, ok: false, credits, report, at: at() };
    }
    const rows = Array.isArray(campaigns.body?.campaigns) ? campaigns.body.campaigns : [];
    try {
      host.log?.info?.(
        `[BENEFITS] ${providerId}: ${rows.length} campaign(s)` +
          (rows.length ? ` — ${rows.map((r) => `${r.campaignKey}:${r.claimStatus}`).join(", ")}` : "")
      );
    } catch {}
    const hasDailyCampaign = rows.some((r) => r.actionType === "CLAIM_BENEFIT");
    statusUnavailable = !hasDailyCampaign;
    if (!hasDailyCampaign) {
      report.push("列表里没有每日签到活动（签到状态不在这个接口里，没法确认今天签没签）");
    }
    if (!rows.length) report.push("无可领取的活动");
    const nowSeconds = Math.floor(nowOf(host) / 1000);
    const creditCampaigns = rows.filter(
      (r) => r.actionType === "CLAIM_BENEFIT" || r.actionType === "VIEW_DETAILS"
    ).length;
    const outcome = await claimAllCampaigns(host, session, rows, nowSeconds, region, providerId, hasDailyCampaign);
    credits += outcome.credits;
    report.push(...outcome.lines);
    signedIn = outcome.signedIn || credits > 0;
    if (!creditCampaigns) report.push("无可领取积分的活动");
  } catch (e) {
    report.push(`异常：${e instanceof Error ? e.message : String(e)}`);
  }
  return {
    upstream: providerId,
    ok: true,
    credits,
    signedIn,
    // 平台的签到状态不在眼前时如实上报（见 statusUnavailable 的来源注）。
    statusUnavailable,
    report,
    at: at(),
  };
}

// quota 面走 quotaProbe 导出（统一形状 §3.1，health 已退役）。kind.refresh 由宿主调度（见偏离条9）。
