// plugins/workbuddy/index.js — WorkBuddy 模拟端插件（JS 形态，照 minimax 已定形）。
//
// 数据面照 TS 现行平移（源：旧 TS 版/lib/workbuddy/，只读对照）：
//   index.ts          登记面：login/health/credential/forward/startup 五个钩子
//   kind.ts           kind 数据面：kind/label/login(browser)/policies/baseUrl/inferWith
//                     及 quotas/outOfCredits 的快照读法（视图归宿主，本插件只产 health 桶）
//   deliver.ts        请求重写：convertRequest 到 openai 面、model 覆盖、max_tokens 目录默认、
//                     conversationId、流/非流分工（非流折叠聚合）
//   transport.ts      buildChatBody（system 首句身份重写、stream 恒 true、删三键、effort 钳制、
//                     reasoning 摘要/verbosity、tools 门、temperature/top_p 目录补）、
//                     conversationIdFor（sha256 → uuidv7 形）、重试两发与状态分类、
//                     aggregateStream 折叠、fetchWorkBuddyCatalog（/v3/config）
//   identity.ts       DEFAULT_SYSTEM 与开头身份句重写（渠道校验 11128）
//   auth/http.ts      authHeaders（X-No-* 四头）、accountHeaders、chatHeaders（桌面端全套头序）、
//                     acpConnectionIdFor、chatBase
//   auth/session.ts   会话形状、session:provider:<id> 行键、jwtUid/jwtExp、normalizeEpoch、
//                     workbuddySessionFrom
//   auth/login.ts     浏览器登录：startLogin（state+authUrl）/pollLogin（11217 等待）/
//                     workbuddyLoginFlow 三步
//   auth/refresh.ts   refreshSession（临期 24h 换令牌、轮换一次性）、workbuddyStatus
//   auth/shared.ts    LOGIN_PENDING=11217、AUTH_PLATFORM、DESKTOP_VERSION_CN、poll/timeout
//   api.ts            workbuddyApi（账号自身 API：UA 立 WorkBuddy）、dataOf、GROWTH、clientToken
//   credits.ts        签到状态格 → health.credits
//   resources.ts      账本两接口 → health.resources 四态 probe（summary + lots）
//   health.ts         一轮：先签到状态、后账本，写 workbuddy 桶 {credits, resources}
//   credential.ts     面板「试一下」（签到状态）/「刷新一下」（只报状态不换令牌）
//   session.ts        startup.ensure/describe
//   benefits.ts       签到 + 成长中心（旅行/任务/连签/盲盒），顺序平移
//   models.ts         cn 引导表（cn-catalog.json）+ 远程目录 parse/curate/merge + clampEffort +
//                     publishList（cn 以表为准、global 以抓到为准）
//   catalog-store.ts  目录行键 workbuddy:catalog:<region>，旧不作废
//   platform-modules.ts（组合根 inject）afterLogin = 目录刷新(force) 后 benefits.runOnce
// IO 只经宿主原语：host.http.fetch / host.store / host.config / host.log / host.now / host.uuid。
// 本模块不碰 fetch/process/require 全局做 IO（等待只用宿主原语 host.sleep，见偏离条 8）。
//
// 插件契约（方案 §3 + §4 走法 A）：manifest + 钩子；forward 走法 A 两面——
//   forward(req, emit)          整请求级自取：组 OpenAI 请求体与桌面端头，经 host.http.fetch
//                               发出，响应事件经 emit 回宿主（非流走 aggregateStream 折叠口径）。
//   forwardStream(req, frame, emit) 宿主 CallStream 逐帧喂已取到的上游 SSE 帧文本
//                               （宿主已剥 data: 前缀，ginm.go streamFrameOf），逐帧译成 ir 事件 JSON emit。
// 两面共用同一份 OpenAI chunk → ir 事件译法（与 go/internal/dialect/chat.go 的流式译法对齐）。
export const manifest = {
  id: "workbuddy-cn",
  api: "^1",
  version: "1.0.0",
  // WorkBuddy（中国区）独立插件；国际区在 plugins/workbuddy-global。
  kind: "workbuddy",
  label: "WorkBuddy（中国区）",
  // TS kind.ts login（浏览器登录，auth/login.ts workbuddyLoginFlow.method）。
  login: "browser",
  // TS kind.ts inferWith：推理凭据即登录会话（access token 本身）。
  inferWith: "session",
  regions: ["cn"],
  // TS kind.ts policies。
  policies: ["single", "fallback"],
  defaultBaseUrl: "https://copilot.tencent.com",
  allowedHosts: [
    "copilot.tencent.com",
    "*.copilot.qq.com",
    "*.sso.copilot.tencent.com",
    "*.sso.codebuddy.cn",
    "www.workbuddy.cn",
    "www.codebuddy.cn",
  ],
  // 面板设置分段规则，原样平移（TS config-group.ts:7）。
  configGroups: [{ prefix: "WORKBUDDY_", group: "workbuddy" }],
};

// ---------------------------------------------------------------------------
// 有意偏离 TS（逐条；背景：插件无 fs/process/node:crypto/timer/signal，IO 只经宿主原语）
// ---------------------------------------------------------------------------
// 1. 方言转换不在插件：TS deliver 用 convertRequest(body, 客户端方言, "openai") 把请求转成
//    OpenAI 面。本插件按 §3/§4 收纯数据面 req（model/input items/stream/tools/账号引用），
//    只做 OpenAI 目标面重写：model 覆盖、max_tokens 目录默认值、stream 恒 true（buildChatBody）；
//    req.body 若已是目标面整包则在其上覆盖。转换层在宿主（pipeline/dialect）。
//    扩展：req.input 为 IR 形（Role/Parts 大写键）或 tools 为 IR 形（Name/Schema）时做最小
//    映射再进重写（仅 Parts/大写键触发，常规 chat 形原样透传；minimax 无此扩展，端到端可达性优先）。
// 2. 超时与 signal 不进插件：host.http.fetch 无 timeout/signal 面。TS 的 TIMEOUT_MS(300s)、
//    CATALOG_TIMEOUT_MS(30s)、requestJson 30s 与 workbuddyChat 的 AbortSignal.any([客户端走了,
//    超时])、aggregateStream 的 signal 检查、deliver 的 runUnderClientGone 与 settlement/
//    underPolicy 冷却结算一律归宿主（CallStream 的 ctx 取消停喂帧、fetch 上限宿主控）。
//    TS transport 的 AbortError 塑形（abortError/isAbortShape）不平移。
// 3. 重试节奏：backoff 用 sleepOf(host.sleep) 等（受调用时限约束，见偏离条 8）。
//    MAX_ATTEMPTS=2、429 读 retry-after 头作退避秒数，两点照 TS。
// 4. 会话存储：行键 session:provider:<账号>（core/credential-ids.ts providerSecretId）与 TS 同。
//    TS account/session.ts 的 writeSession 戳守卫（loginAtMs 先比、generation 后比，
//    非 force 不覆盖更新的会话）在插件面复刻为 saveSession 的 stamp 比较；login commit 与
//    startup 登录走 force 直写（TS commit 本就 force:true）。旧行 session:workbuddy:<region>
//    一次接管保留（仅内置账号 workbuddy-cn，照 TS loadSession）。
// 5. 设备身份：TS deriveDeviceIdentity(uid, deviceSalt(dataDir))，盐在 DB salt:device 或
//    数据目录 identity.salt 文件。插件无 fs，只认 host.store 的 salt:device；缺失时经宿主随机
//    源生成并落 store。HMAC-SHA256 优先 host.crypto.hmacSha256（若有），否则本文件纯 JS
//    SHA256+HMAC。accountHeaders 因此异步化（TS 同步面）。
// 6. 加密原语：sha256 优先 host.crypto.sha256（hex/base64url/字节三形都认），否则纯 JS SHA256
//    实现（冒烟时与 node:crypto 对拍）。随机字节优先 host.crypto.randomBytes，其次 host.uuid
//    拼 hex，最后 Math.random 兜底（仅桩/无宿主环境；真宿主的 uuid 是 crypto/rand 出的）。
//    uuidv7 形状复刻 core/ids.ts 的正则面（12 时间 + '7' + 3 随机 + 变体 + 15 随机）。
// 7. 目录存储：TS catalog-store 把行写在 cache 表（行形 {data:{models,at}, at}）。插件面值形
//    就是插件自写自读的约定：workbuddy:catalog:<region> → {models, at}。models() 是同步钩子，
//    读不到 store；内存目录表靠 startup.ensure / catalogRefresh 启动时从 store 水合
//    （对应 TS initWorkBuddyCatalog 启动读库那一步），水合时机见偏离条 13。
//    cn 引导表 32 行内嵌（cn-catalog.json → models.ts loadBundledCnCatalog 的逐行平移，
//    加载逻辑同：context 缺省 200000、maxOutput 缺省 8192、defaultEffort 空串不写、
//    canDisableThinking 非布尔落 null）。
// 8. 等待类节奏：backoff 与 poll 间隔等待统一用宿主原语 host.sleep（受当前 hook 调用
//    时限约束，超限/取消即 reject）；缺少 host.sleep 视为宿主版本不兼容，明确抛配置错
//    （不静默降级，minimax 偏离条 6 同款纪律）。loginFlow.poll 一次只做一轮：最多等一个
//    pollIntervalMs，向上游问一轮，返回 pending / approved / failed / expired；登录窗口
//    过期仍由票据 expiresAtMs 决定（不在 poll 内循环到 deadline）。startup.ensure 仍轮询
//    到终态（受宿主调用时限约束）。
// 9. upstream-log.ts 三面：logUpstreamBody → host.log.info 一行（正文先抹敏感字段再截 500，
//    同 TS scrubForLog 的长度面）；logCredentialRejection 的 auth.log 文件面砍掉（无 fs 原语），
//    改 host.log.error 一行（provider + 正文，宿主落盘前脱敏）；logUpstreamPayload 的调试文件
//    面砍掉，FACADE_DEBUG_UPSTREAM 在插件配置作用域（仅 WORKBUDDY_ 前缀）外读不到，整面不平移。
// 10. 错误面：TS transport 抛 AuthError 并用 withUpstreamAnswer/withBusinessCode/
//     withCooldownUntil 把上游状态/正文/业务码/冷却时刻挂在错上给路由层。插件照 minimax 前例：
//     401/403 抛 WbError（internal 串带代次、user 串带上游原话截断、status 503，错上另挂
//     upstreamStatus/bodyText），其余平台拒绝不抛——emit KError 并在返回值 upstreamError 里
//     留痕 {status, message, businessCode, retryAfterMs, bodyText}，由宿主结算面读它。
//     scrubForClient 的字段级抹洗在插件面简化为 Bearer/JWT 形态替换 + 截断；终审脱敏在宿主。
// 11. 帧面：宿主 CallStream 已剥 data: 前缀且丢弃 event:/注释行（pluginrt ginm.go
//     streamFrameOf），所以 SSE 的 event:error 事件名进不了 forwardStream，靠 data 内的
//     error 字段识别（TS readOpenAIChunks 的 event 面在缓冲 forward 的 splitSseFrames 里同样
//     只认 error 字段）。多行 data 续行拼接与 parseLooseJson 的字符串内裸控制字符修复照
//     core/sse-stream.ts 平移（缓冲面）；200 业务错误信封（isBusinessErrorEnvelope）
//     照 aggregateStream 口径统领流式面（TS 流式 deliverOpenAIStream 路径不单独查信封——
//     统一成 KError 防空 200，有意偏离见交付报告）。
// 12. health 返回 TS 快照桶形 {credits, resources}（照 health.ts 的写入形：credits 只在
//     ok 时给值否则 null，resources 是四态 probe 原样），不产出 §5.1 后置的三格统一视图——
//     TS kind.quotas 正是从 resources 读出视图的（total=resources.total、used=Σgroups.used、
//     lots 映射、note 一句话摘要，kind.ts:52-98），视图归一留宿主。
// 13. startup.afterLogin：TS 的对应面是组合根 inject（platform-modules.ts：目录刷新 force
//     双区 + benefits.runOnce）。插件面归宿主注入的 afterLogin(accountRef) 只做本账号这一区：
//     catalogRefresh(force) 本区 + benefits 本账号；双区遍历（refreshWorkBuddyCatalog 按
//     平台行分组逐区问各自账号，catalog-routes.ts:46-69）与 runOnce 调度归宿主。
// 14. kind.refresh（定时器换令牌）由宿主调度层承担（§4：只有定时 refresh 换，请求路径不换）；
//     refreshSession 原子操作照 TS 导出给宿主调度（见偏离条 3 的同款安排，minimax 无此导出，
//     workbuddy 的 panel credential.refresh 在 TS 本就不触网、只报状态，照旧）。workbuddyStatus
//     的 deadSession（平台拒过这份会话）分支无宿主原语对应，不平移——credentialOf 不带
//     refused 格，面板侧「令牌被拒绝」结论改由 health 的 unauthorized probe 给出。
// 15. ctx.profile 的 catalogMaxOutput/catalogModel 注入面：TS deliver 经它查目录。插件面
//     由 req.catalogMaxOutput / req.catalogModel 可选字段优先，其次本插件内存目录表（本区），
//     都查不到时 max_tokens 落 64000（TS deliver 的 ?? 64000 原样一格）、wbModel 落 null
//     （buildChatBody 跳过模型分支，照 TS model 为空时的行为）。
// 16. region 来源：TS regionOf 读 provider 行的 region 字段（行都没有也按默认区答）。
//     插件面 accountRef.region 优先、次会话 region、次 cn（regionFrom 字面 global 才 global，
//     大小写敏感照 TS）。loginHint 里 clearHint 的 CLI 清除命令是 TS 网关的运维面，Go 宿主
//     无对应物，文案改面板登录引导（偏离文案一格）。
// 17. ENDPOINTS.origin（www.codebuddy.cn/ai）：TS 定义了但 auth/* 与 api.ts 全程未用
//     （grep 实测只有 endpoints.ts 的定义处）。插件照代码为准：只进 allowedHosts 声明，
//     不发 Origin/Referer 头。auth.ts 头注称 origin 随请求头发出，与代码不符。
// 18. login() 的 authLog 落盘（tokenFingerprint 指纹行）不平移：插件只发 host.log.info 的
//     登录完成行，不打令牌指纹（指纹面归宿主凭据日志）。

// ---------------------------------------------------------------------------
// 地址与常量（TS 真值；env 覆写经 host.config.get 在调用时读，缺省落表内默认）
// ---------------------------------------------------------------------------

const ENDPOINT_DEFAULTS = {
  cn: { base: "https://copilot.tencent.com", origin: "https://www.codebuddy.cn" },
  global: { base: "https://www.workbuddy.ai", origin: "https://www.codebuddy.ai" },
};
const AUTH_STATE_PATH = "/v2/plugin/auth/state"; // auth/endpoints.ts
const AUTH_TOKEN_PATH = "/v2/plugin/auth/token"; // 同上
const LOGIN_ACCOUNT_PATH = "/v2/plugin/login/account"; // 同上
const REFRESH_PATH = "/v2/plugin/auth/token/refresh"; // 同上
const CONFIG_PATH = "/v3/config"; // 同上
const CHAT_PATH = "/v2/chat/completions"; // transport.ts CHAT_PATH
const SUMMARY_PATH = "/billing/meter/get-user-resource-summary"; // resources.ts（无 /v2 前缀）
const PACKAGES_PATH = "/billing/meter/get-user-resource-free-packages"; // resources.ts
const GROWTH = "/v2/activity/growth"; // api.ts GROWTH
const LOGIN_PENDING = 11217; // auth/shared.ts
const DEFAULT_AUTH_PLATFORM = "workbuddy"; // auth/shared.ts（WORKBUDDY_AUTH_PLATFORM）
const APP_VERSIONS = { cn: "5.13.2", global: "5.12.5" }; // 上游最新协议（WORKBUDDY_VERSION 覆写优先）
const CLI_VERSIONS = { cn: "2.185.0", global: "2.181.0" };
const APP_NAMES = { cn: "WorkBuddy", global: "workbuddy-ai" };
const DEFAULT_DESKTOP_VERSION = "5.13.2"; // 兼容旧引用名；按区取值见 APP_VERSIONS
const DEFAULT_REFRESH_BUFFER_MS = 24 * 3600 * 1000; // auth/shared.ts（WORKBUDDY_REFRESH_BUFFER_MS）
const DEFAULT_POLL_INTERVAL_MS = 3000; // auth/shared.ts POLL_INTERVAL_MS（WORKBUDDY_LOGIN_POLL_MS）
const DEFAULT_LOGIN_TIMEOUT_MS = 10 * 60 * 1000; // auth/shared.ts（WORKBUDDY_LOGIN_TIMEOUT_MS）
const DEFAULT_CATALOG_TTL_MS = 48 * 60 * 1000; // catalog-store.ts（WORKBUDDY_CATALOG_TTL_MS）
const MAX_ATTEMPTS = 2; // transport.ts
const DEFAULT_MAX_TOKENS = 64000; // deliver.ts 的 ?? 64000
const ACTIVITY_START = "2026-06-17"; // benefits.ts pickMissedDays

// ir.Event Kind 序号（go/internal/ir/ir.go EventKind iota）。
const K = {
  Start: 0, Text: 1, Think: 2, ThinkStart: 3, Sig: 4, Sealed: 5,
  ToolStart: 6, ToolArgs: 7, Search: 8, Advice: 9, Stop: 10, Usage: 11, Error: 12, Alive: 13,
};

class WbError extends Error {
  constructor(message, kind = "config", status = 500) {
    // pluginrt only surfaces error.message; TS AuthError.hint is the user-facing
    // sentence, so carry the hint as message when the second arg is a hint.
    const hint = kind && kind !== "config" && kind !== "auth" ? String(kind) : "";
    super(hint || message);
    this.kind = kind;
    this.status = status;
  }
}

// TS core/credential-ids.ts providerSecretId：会话行键。
const sessionKey = (accountId) => `session:provider:${accountId}`;
// TS catalog-store.ts catalogId：目录行键，一区一行。
const catalogKey = (region) => `workbuddy:catalog:${region}`;
// TS device-identity.ts SALT_ID。
const SALT_KEY = "salt:device";
// TS auth/session.ts legacySessionId（旧行，一区一份，只被内置账号接管）。
const legacySessionKey = (region) => `session:workbuddy:${region}`;

const hasTokens = (raw) =>
  !!raw && typeof raw === "object" && Boolean(raw.accessToken) && Boolean(raw.refreshToken);

// ---------------------------------------------------------------------------
// cn 引导目录表（TS models.ts WORKBUDDY_CN_MODELS，源 cn-catalog.json 逐行平移）
// ---------------------------------------------------------------------------

const CN_CATALOG_ROWS = [
  { id: "balanced-model", name: "均衡", credits: 0.5, contextWindow: 300000, maxOutputTokens: 48000, vision: true, tools: true, reasoning: true, onlyReasoning: true, efforts: [], defaultEffort: "medium", canDisableThinking: null },
  { id: "deep-model", name: "极致", credits: 1, contextWindow: 300000, maxOutputTokens: 48000, vision: true, tools: true, reasoning: true, onlyReasoning: true, efforts: [], defaultEffort: "medium", canDisableThinking: null },
  { id: "deepseek-r1-0528", name: "deepseek-r1", credits: null, contextWindow: 96000, maxOutputTokens: 8192, vision: false, tools: false, reasoning: false, onlyReasoning: false, efforts: [], defaultEffort: "", canDisableThinking: null },
  { id: "deepseek-v3-0324", name: "deepseek-v3", credits: null, contextWindow: 96000, maxOutputTokens: 8192, vision: false, tools: false, reasoning: false, onlyReasoning: false, efforts: [], defaultEffort: "", canDisableThinking: null },
  { id: "deepseek-v3-1", name: "DeepSeek-V3.1", credits: 0.52, contextWindow: 96000, maxOutputTokens: 32000, vision: true, tools: true, reasoning: false, onlyReasoning: false, efforts: [], defaultEffort: "", canDisableThinking: null },
  { id: "deepseek-v4-flash", name: "Deepseek-V4-Flash", credits: 0.17, contextWindow: 1000000, maxOutputTokens: 50000, vision: true, tools: true, reasoning: true, onlyReasoning: false, efforts: ["high", "xhigh"], defaultEffort: "high", canDisableThinking: true },
  { id: "deepseek-v4-pro", name: "DeepSeek-V4-Pro", credits: 0.51, contextWindow: 1000000, maxOutputTokens: 128000, vision: true, tools: true, reasoning: true, onlyReasoning: false, efforts: ["high", "xhigh"], defaultEffort: "high", canDisableThinking: true },
  { id: "deepseek-v4.1-flash", name: "DeepSeek-V4.1-Flash", credits: 0.11, contextWindow: 1000000, maxOutputTokens: 128000, vision: true, tools: true, reasoning: true, onlyReasoning: true, efforts: ["none", "low", "high", "max"], defaultEffort: "high", canDisableThinking: true },
  { id: "fast-model", name: "快速", credits: 0.15, contextWindow: 300000, maxOutputTokens: 48000, vision: true, tools: true, reasoning: true, onlyReasoning: true, efforts: [], defaultEffort: "medium", canDisableThinking: null },
  { id: "glm-4.6", name: "GLM-4.6", credits: 0.23, contextWindow: 168000, maxOutputTokens: 32000, vision: true, tools: true, reasoning: true, onlyReasoning: false, efforts: [], defaultEffort: "", canDisableThinking: null },
  { id: "glm-4.6v", name: "GLM-4.6V", credits: 0.11, contextWindow: 128000, maxOutputTokens: 32000, vision: true, tools: true, reasoning: true, onlyReasoning: true, efforts: [], defaultEffort: "", canDisableThinking: null },
  { id: "glm-5.0-turbo", name: "GLM-5.0-Turbo", credits: 0.95, contextWindow: 200000, maxOutputTokens: 48000, vision: true, tools: true, reasoning: true, onlyReasoning: true, efforts: [], defaultEffort: "medium", canDisableThinking: null },
  { id: "glm-5.2", name: "GLM-5.2", credits: 0.79, contextWindow: 1000000, maxOutputTokens: 64000, vision: true, tools: true, reasoning: true, onlyReasoning: false, efforts: ["high", "xhigh"], defaultEffort: "high", canDisableThinking: true },
  { id: "glm-5.3", name: "GLM-5.3", credits: 0.69, contextWindow: 1000000, maxOutputTokens: 64000, vision: true, tools: true, reasoning: true, onlyReasoning: true, efforts: ["low", "high", "max"], defaultEffort: "high", canDisableThinking: false },
  { id: "glm-5.3-flash", name: "GLM-5.3-Flash", credits: 0.08, contextWindow: 1000000, maxOutputTokens: 131072, vision: true, tools: true, reasoning: true, onlyReasoning: true, efforts: ["low", "high", "max"], defaultEffort: "high", canDisableThinking: false },
  { id: "hunyuan-2.0-instruct", name: "Hunyuan-2.0-Instruct", credits: null, contextWindow: 128000, maxOutputTokens: 16000, vision: true, tools: true, reasoning: true, onlyReasoning: true, efforts: [], defaultEffort: "medium", canDisableThinking: null },
  { id: "hunyuan-chat", name: "Hunyuan-Turbos", credits: null, contextWindow: 128000, maxOutputTokens: 8192, vision: true, tools: true, reasoning: false, onlyReasoning: false, efforts: [], defaultEffort: "", canDisableThinking: null },
  { id: "hy3", name: "Hy3", credits: 0, contextWindow: 192000, maxOutputTokens: 64000, vision: true, tools: true, reasoning: true, onlyReasoning: true, efforts: ["low", "high"], defaultEffort: "high", canDisableThinking: false },
  { id: "hy3-x", name: "Hy3", credits: 0.05, contextWindow: 192000, maxOutputTokens: 64000, vision: true, tools: true, reasoning: true, onlyReasoning: true, efforts: ["low", "high"], defaultEffort: "high", canDisableThinking: false },
  { id: "hy4free", name: "Hy4", credits: 0, contextWindow: 960000, maxOutputTokens: 64000, vision: true, tools: true, reasoning: true, onlyReasoning: true, efforts: ["high"], defaultEffort: "high", canDisableThinking: false },
  { id: "hy4std", name: "Hy4", credits: 0.29, contextWindow: 960000, maxOutputTokens: 64000, vision: true, tools: true, reasoning: true, onlyReasoning: true, efforts: ["high"], defaultEffort: "high", canDisableThinking: false },
  { id: "kimi-k2-thinking", name: "Kimi-K2-Thinking", credits: 0.54, contextWindow: 256000, maxOutputTokens: 32000, vision: true, tools: true, reasoning: true, onlyReasoning: true, efforts: [], defaultEffort: "medium", canDisableThinking: null },
  { id: "kimi-k2.5", name: "Kimi-K2.5", credits: 0.45, contextWindow: 256000, maxOutputTokens: 32000, vision: true, tools: true, reasoning: true, onlyReasoning: true, efforts: [], defaultEffort: "medium", canDisableThinking: null },
  { id: "kimi-k2.8-preview", name: "Kimi-K2.8-Preview", credits: 0.77, contextWindow: 1000000, maxOutputTokens: 64000, vision: true, tools: true, reasoning: true, onlyReasoning: true, efforts: ["low", "high", "max"], defaultEffort: "high", canDisableThinking: true },
  { id: "kimi-k3-1", name: "Kimi-K3", credits: 1.62, contextWindow: 1000000, maxOutputTokens: 32000, vision: true, tools: true, reasoning: true, onlyReasoning: true, efforts: ["low", "high", "xhigh"], defaultEffort: "high", canDisableThinking: true },
  { id: "kimi-k3.1-pro", name: "Kimi-K3.1-Pro", credits: 0.97, contextWindow: 1000000, maxOutputTokens: 32000, vision: true, tools: true, reasoning: true, onlyReasoning: true, efforts: ["low", "high", "max"], defaultEffort: "high", canDisableThinking: false },
  { id: "mimo-v2.6-pro", name: "Xiaomi MiMo-V2.6-Pro", credits: 0.13, contextWindow: 1000000, maxOutputTokens: 128000, vision: true, tools: true, reasoning: true, onlyReasoning: true, efforts: [], defaultEffort: "high", canDisableThinking: null },
  { id: "minimax-m2.5", name: "MiniMax-M2.5", credits: 0.18, contextWindow: 200000, maxOutputTokens: 48000, vision: true, tools: true, reasoning: true, onlyReasoning: true, efforts: [], defaultEffort: "medium", canDisableThinking: null },
  { id: "minimax-m2.7", name: "MiniMax-M2.7", credits: 0.26, contextWindow: 200000, maxOutputTokens: 48000, vision: true, tools: true, reasoning: true, onlyReasoning: true, efforts: [], defaultEffort: "medium", canDisableThinking: null },
  { id: "minimax-m3.1-flash", name: "MiniMax-M3.1-Flash", credits: 0.08, contextWindow: 1000000, maxOutputTokens: 128000, vision: true, tools: true, reasoning: true, onlyReasoning: true, efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "max", canDisableThinking: false },
  { id: "space-bunny", name: "Space-Bunny", credits: 0.08, contextWindow: 1000000, maxOutputTokens: 128000, vision: true, tools: true, reasoning: true, onlyReasoning: true, efforts: ["low", "medium", "high", "xhigh", "max"], defaultEffort: "max", canDisableThinking: false },
  { id: "step-5-preview", name: "Step-5-Preview", credits: 0.33, contextWindow: 1000000, maxOutputTokens: 64000, vision: true, tools: true, reasoning: true, onlyReasoning: true, efforts: ["low", "medium", "high"], defaultEffort: "high", canDisableThinking: false },
  { id: "auto", name: "Auto", credits: null, contextWindow: 168000, maxOutputTokens: 8192, vision: true, tools: true, reasoning: false, onlyReasoning: false, efforts: [], defaultEffort: "", canDisableThinking: null },
  { id: "hy4-preview-f", name: "Hy4 preview", credits: null, contextWindow: 1000000, maxOutputTokens: 8192, vision: true, tools: true, reasoning: true, onlyReasoning: false, efforts: ["high"], defaultEffort: "high", canDisableThinking: null },
  { id: "glm-5v-turbo", name: "GLM-5v-Turbo", credits: null, contextWindow: 200000, maxOutputTokens: 8192, vision: true, tools: true, reasoning: false, onlyReasoning: false, efforts: [], defaultEffort: "", canDisableThinking: null },
  { id: "kimi-k3.1-pro-highspeed", name: "kimi-k3.1-pro-highspeed", credits: null, contextWindow: 1000000, maxOutputTokens: 32000, vision: true, tools: true, reasoning: true, onlyReasoning: false, efforts: ["low", "high", "max"], defaultEffort: "high", canDisableThinking: null },
  { id: "kimi-k2.7", name: "Kimi-K2.7-Code", credits: null, contextWindow: 256000, maxOutputTokens: 8192, vision: true, tools: true, reasoning: false, onlyReasoning: false, efforts: [], defaultEffort: "", canDisableThinking: null },
  { id: "kimi-k2.6", name: "Kimi-K2.6", credits: null, contextWindow: 256000, maxOutputTokens: 8192, vision: true, tools: true, reasoning: false, onlyReasoning: false, efforts: [], defaultEffort: "", canDisableThinking: null },
  { id: "minimax-m3", name: "MiniMax-M3", credits: null, contextWindow: 512000, maxOutputTokens: 8192, vision: true, tools: true, reasoning: false, onlyReasoning: false, efforts: [], defaultEffort: "", canDisableThinking: null },
  { id: "deepseek-v4.1-flash-sg", name: "deepseek-v4.1-flash-sg", credits: 0.03, contextWindow: 1000000, maxOutputTokens: 128000, vision: true, tools: true, reasoning: true, onlyReasoning: true, efforts: ["none", "low", "high", "max"], defaultEffort: "high", canDisableThinking: true },
];

// TS models.ts loadBundledCnCatalog 的行映射（读不到 cn-catalog.json 时回空表——
// 插件面表是内嵌字面量，恒在）。
const CN_MODELS = CN_CATALOG_ROWS.map((row) => ({
  id: row.id,
  display_name: row.name || row.id,
  credits: typeof row.credits === "number" ? row.credits : null,
  context: Number(row.contextWindow) || 200000,
  maxOutput: Number(row.maxOutputTokens) || 8192,
  vision: row.vision === true,
  tools: row.tools === true,
  reasoning: row.reasoning === true,
  onlyReasoning: row.onlyReasoning === true,
  efforts: Array.isArray(row.efforts) ? row.efforts.map(String) : [],
  ...(typeof row.defaultEffort === "string" && row.defaultEffort ? { defaultEffort: row.defaultEffort } : {}),
  canDisableThinking: typeof row.canDisableThinking === "boolean" ? row.canDisableThinking : null,
}));
const CN_BY_ID = new Map(CN_MODELS.map((m) => [m.id, m]));

// 国际区兜底表（上游 AI_MODELS 元组 [id, name, context, efforts?, maxOutput?]；
// credits 按上游捕获的 /v3/config 回填，仅兜底，远程刷新会覆盖，未捕获置 null）。
const GLOBAL_MODELS = [
  ["default-model", "Default", 176000, undefined, 24000, null],
  ["fast-model", "Fast", 200000, undefined, 32000, 0.34],
  ["balanced-model", "Balanced", 256000, undefined, undefined, null],
  ["primary-model", "Primary", 272000, undefined, 72000, 3.31],
  ["deep-model", "Deep", 176000, undefined, undefined, null],
  ["gpt-5.5", "GPT-5.5", 1000000, undefined, undefined, null],
  ["gpt-5.4", "GPT-5.4", 272000, undefined, undefined, null],
  ["gpt-5.3-codex", "GPT-5.3-Codex", 272000, undefined, undefined, null],
  ["gemini-3.1-pro", "Gemini-3.1-Pro", 400000, undefined, undefined, null],
  ["gemini-3.5-flash", "Gemini-3.5-Flash", 1000000, undefined, 65536, 0.99],
  ["glm-5.3", "GLM-5.3", 1000000, ["low", "high", "max"], undefined, null],
  ["glm-5.2", "GLM-5.2", 1000000, ["high", "xhigh"], 48000, 0.79],
  ["hy3", "Hy3", 192000, ["low", "high"], 64000, 0],
  ["kimi-k3", "Kimi-K3", 1000000, undefined, 32000, 1.62],
  ["kimi-k2.6", "Kimi-K2.6", 256000, undefined, undefined, null],
  ["minimax-m3", "MiniMax-M3", 512000, undefined, undefined, null],
].map(([id, name, context, efforts, maxOutput, credits]) => ({
  id,
  display_name: name,
  credits: typeof credits === "number" ? credits : null,
  context: context || 200000,
  maxOutput: maxOutput || 8192,
  // 国际区 glm-5.3/glm-5.2 实测吞图：vision 强制 false（与其 config supportsImages:true 相反，上游实测）。
  vision: id === "glm-5.3" || id === "glm-5.2" ? false : true,
  tools: true,
  reasoning: Array.isArray(efforts) && efforts.length > 0,
  onlyReasoning: false,
  efforts: Array.isArray(efforts) ? [...efforts] : [],
  canDisableThinking: null,
}));
const GLOBAL_BY_ID = new Map(GLOBAL_MODELS.map((m) => [m.id, m]));

// TS models.ts：非对话模型与已知坏模型（glm-5.1 实测恒拒 11133）。
const NON_CHAT_PREFIXES = ["codewise-", "completion-"];
const NON_CHAT_SUFFIXES = ["-image-alpha", "-image-alpha-edit", "-taco-completion"];
const NON_CHAT_MODELS = new Set(["lite", "default", "default-1", "default-1.1", "default-1.2"]);
const BROKEN_MODELS = new Set(["glm-5.1"]);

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
// 每个区域插件实例固定一个区域；workbuddy-global 包装入口调用 configureRegion("global")。
let pluginRegion = "cn";
export function configureRegion(region) {
  pluginRegion = region === "global" ? "global" : "cn";
}
const regionFrom = (_region) => pluginRegion;

// TS identity.ts DEFAULT_SYSTEM：官方客户端的开场白逐字形。
const DEFAULT_SYSTEM = "You are CodeBuddy Code.";
const FOREIGN_IDENTITIES = [
  {
    pattern: /^(\s*)You are Claude Code(?:,\s*Anthropic[’']s official CLI for Claude)?\.?/i,
    replacement: `$1${DEFAULT_SYSTEM}`,
  },
];
function rewriteIdentity(content) {
  let out = content;
  for (const { pattern, replacement } of FOREIGN_IDENTITIES) {
    if (pattern.test(out)) out = out.replace(pattern, replacement);
  }
  return out;
}
function rewriteSystemContent(content) {
  if (typeof content === "string") return rewriteIdentity(content);
  if (!Array.isArray(content)) return content;
  return content.map((part, index) => {
    if (index !== 0) return part;
    if (typeof part === "string") return rewriteIdentity(part);
    if (!part || typeof part !== "object") return part;
    const text = part.text;
    if (typeof text !== "string") return part;
    return { ...part, text: rewriteIdentity(text) };
  });
}

// --- 纯 JS SHA256 / HMAC（node:crypto sha256/hmac 的等价实现；UTF-8 输入输出字节） ---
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
const bytesToHex = (bytes) =>bytes.map((b) => (b & 0xff).toString(16).padStart(2, "0")).join("");
function hexToBytes(hex) {
  const out = [];
  for (let i = 0; i + 1 < hex.length; i += 2) out.push(parseInt(hex.slice(i, i + 2), 16) & 0xff);
  return out;
}
// base64url → 字节（JWT 载荷与宿主 sha256 的 base64url 形共用）。
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function base64UrlToBytes(text) {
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
const base64UrlDecodePure = (text) => bytesToUtf8(base64UrlToBytes(text));
// 宿主 crypto.sha256 返回值归一成字节：hex 串、base64url 串、字节数组三种形都认。
function digestToBytes(digest) {
  if (Array.isArray(digest) || digest instanceof Uint8Array) return [...digest].slice(0, 32);
  if (typeof digest === "string") {
    const t = digest.trim();
    if (/^[0-9a-fA-F]{64}$/.test(t)) return hexToBytes(t.toLowerCase());
    return base64UrlToBytes(t).slice(0, 32);
  }
  return null;
}
async function sha256DigestOf(host, text) {
  const fn = host?.crypto?.sha256;
  if (typeof fn === "function") {
    try {
      const v = fn.call(host.crypto, text);
      const digest = v && typeof v.then === "function" ? await v : v;
      const bytes = digestToBytes(digest);
      if (bytes && bytes.length === 32) return bytes;
    } catch {
      // 宿主原语不可用时落纯 JS，不因它炸掉请求。
    }
  }
  return sha256BytesPure(utf8Bytes(text));
}
async function hmacSha256DigestOf(host, keyText, msgText) {
  const fn = host?.crypto?.hmacSha256;
  if (typeof fn === "function") {
    try {
      const v = fn.call(host.crypto, keyText, msgText);
      const digest = v && typeof v.then === "function" ? await v : v;
      const bytes = digestToBytes(digest);
      if (bytes && bytes.length === 32) return bytes;
    } catch {
      // 落纯 JS HMAC。
    }
  }
  return hmacSha256BytesPure(utf8Bytes(keyText), utf8Bytes(msgText));
}
// 测试/对拍辅助（宿主桩与离线对照用，不在热路径）。
export function __sha256HexPure(text) {
  return bytesToHex(sha256BytesPure(utf8Bytes(text)));
}
export function __hmacSha256HexPure(keyText, msgText) {
  return bytesToHex(hmacSha256BytesPure(utf8Bytes(keyText), utf8Bytes(msgText)));
}

// ---------------------------------------------------------------------------
// 宿主绑定（同 minimax 形状）：模块求值期无 host，宿主分发时经 __bindHost 或全局 host 注入。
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
  // loginFlow 三步在 TS 侧带宿主富对象 ctx；本插件各步允许首参直接给 host（minimax 同形状），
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
    throw new WbError("宿主未提供 host.sleep 原语（宿主版本不兼容，无法等待）", "config", 500);
  }
  await fn.call(host, ms);
}
async function randomBytesOf(host, n) {
  const rb = host?.crypto?.randomBytes;
  if (typeof rb === "function") {
    try {
      const v = rb.call(host.crypto, n);
      const bytes = v && typeof v.then === "function" ? await v : v;
      if (Array.isArray(bytes) || bytes instanceof Uint8Array) return [...bytes].slice(0, n);
      if (typeof bytes === "string") {
        if (/^[0-9a-fA-F]+$/.test(bytes) && bytes.length >= n * 2) return hexToBytes(bytes).slice(0, n);
        const fromText = utf8Bytes(bytes);
        if (fromText.length >= n) return fromText.slice(0, n);
      }
    } catch {
      // 落下面的 uuid 随机源。
    }
  }
  if (typeof host?.uuid === "function") {
    let hex = "";
    while (hex.length < n * 2) hex += String(host.uuid()).replace(/[^0-9a-fA-F]/g, "");
    return hexToBytes(hex).slice(0, n);
  }
  const out = [];
  for (let i = 0; i < n; i++) out.push(Math.floor(Math.random() * 256));
  return out;
}
async function randomHexOf(host, nBytes) {
  return bytesToHex(await randomBytesOf(host, nBytes));
}
async function uuidv4Of(host) {
  if (typeof host?.uuid === "function") return String(host.uuid());
  const b = await randomBytesOf(host, 16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = bytesToHex(b);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
// TS core/ids.ts uuidv7Hex/uuidv7：48 位时间戳 + 版本 7 + 变体位，形状复刻。
async function uuidv7HexOf(host) {
  const time = nowOf(host).toString(16).padStart(12, "0").slice(-12);
  const rand = await randomBytesOf(host, 11);
  const version = (((rand[10] & 0x07) | 0x07) >>> 0).toString(16);
  const variant = (((rand[9] & 0x03) | 0x08) >>> 0).toString(16);
  const r = bytesToHex(rand.slice(0, 10));
  return `${time}${version}${r.slice(0, 3)}${variant}${r.slice(3, 18)}`;
}
async function uuidv7Of(host) {
  const hex = await uuidv7HexOf(host);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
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
// TS auth/endpoints.ts ENDPOINTS：base/origin 的 env 覆写在调用时读。
async function endpointsOf(host, region) {
  if (region === "global") {
    return {
      base: bareHost(await cfgString(host, "WORKBUDDY_GLOBAL_BASE", ENDPOINT_DEFAULTS.global.base)),
      origin: bareHost(await cfgString(host, "WORKBUDDY_GLOBAL_ORIGIN", ENDPOINT_DEFAULTS.global.origin)),
    };
  }
  return {
    base: bareHost(await cfgString(host, "WORKBUDDY_CN_BASE", ENDPOINT_DEFAULTS.cn.base)),
    origin: bareHost(await cfgString(host, "WORKBUDDY_CN_ORIGIN", ENDPOINT_DEFAULTS.cn.origin)),
  };
}
async function desktopVersionOf(host, region) {
  const r = regionFrom(region ?? pluginRegion);
  const override = (await cfgGet(host, "WORKBUDDY_VERSION")).trim();
  // 覆写优先；非法形（空白/不可见形）回落本区默认，合法非空串照旧放行。
  if (override && /^[0-9A-Za-z][0-9A-Za-z.\-+]*$/.test(override)) return override;
  return APP_VERSIONS[r];
}
function cliVersionOf(region) {
  return CLI_VERSIONS[regionFrom(region ?? pluginRegion)];
}
function appNameOf(region) {
  return APP_NAMES[regionFrom(region ?? pluginRegion)];
}
// 主 UA（chat / 目录抓取 CLI 全形）：WorkBuddy/<app> <appName>/<app> CLI/<cli>
async function mainUserAgentOf(host, region) {
  const r = regionFrom(region ?? pluginRegion);
  const app = await desktopVersionOf(host, r);
  return `WorkBuddy/${app} ${appNameOf(r)}/${app} CLI/${cliVersionOf(r)}`;
}
function enterpriseHeadersOf(session) {
  const id = String(session?.enterpriseId ?? "").trim();
  return id ? { "X-Enterprise-Id": id, "X-Tenant-Id": id } : {};
}
// 企业云托管域 → https://<domain>；IOA 集排除（上游实测这两域不走企业路由）。
const IOA_DOMAINS = new Set(["tencent.sso.copilot.tencent.com", "tencent.sso.codebuddy.cn"]);
function endpointOfCloud(domain) {
  const d = String(domain ?? "").trim().toLowerCase();
  if (!d || IOA_DOMAINS.has(d)) return null;
  if (
    /^[a-z0-9-]+\.sso\.copilot\.tencent\.com$/.test(d) ||
    /^[a-z0-9-]+\.copilot\.qq\.com$/.test(d) ||
    /^[a-z0-9-]+\.sso\.codebuddy\.cn$/.test(d)
  ) {
    return `https://${d}`;
  }
  return null;
}
// host.http.fetch 的响应面：真宿主回 {status, headers, body}，既有插件桩回 {status, headers, bodyText}。
// 两面都认（bodyText 优先——既有插件已按此读，真宿主侧由其桩/集成层对齐）。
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
// TS core/log-scrub.ts scrubForClient 的插件面简化：Bearer/JWT 形态抹掉后截断（偏离条 10）。
function scrubForClient(text, max) {
  const cleaned = String(text ?? "")
    .replace(/Bearer\s+\S+/gi, "Bearer ***")
    .replace(/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "***");
  return max && cleaned.length > max ? cleaned.slice(0, max) : cleaned;
}
function logWarn(host, msg) {
  try {
    host?.log?.warn?.(msg);
  } catch {}
}
function logInfo(host, msg) {
  try {
    host?.log?.info?.(msg);
  } catch {}
}
function logError(host, msg) {
  try {
    host?.log?.error?.(msg);
  } catch {}
}

// TS upstream/status.ts retryAfterMs 的完整平移：头优先（秒数或 HTTP 日期），
// 正文兜底带分句边界与重试语义门、一分钟上限。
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
const RETRY_SEMANTIC = /\b(?:retry|retries|retried|retrying|try\s+again|waits?|waiting|resets?|restored|restore)\b|重试|等待|恢复/i;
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
function unitToMs(rawN, unit) {
  const n = Number(rawN);
  if (!Number.isFinite(n)) return null;
  const u = String(unit).toLowerCase();
  if (u.startsWith("ms") || u.startsWith("millisecond")) return Math.round(n);
  if (u.startsWith("s") || u === "秒" || u === "秒钟") return Math.round(n * 1000);
  if (u.startsWith("m") || u === "分钟") return Math.round(n * 60_000);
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
  return retryAfterFromBody(bodyText);
}
// TS upstream/status.ts businessCodeOfPayload/businessCodeOfBody/isBusinessErrorEnvelope。
function businessCodeOfPayload(payload) {
  if (!isPlainObject(payload)) return null;
  for (const value of [payload.error?.code, payload.code]) {
    if (typeof value === "string") {
      const text = value.trim();
      if (text && text !== "0") return text;
      continue;
    }
    if (typeof value === "number" && Number.isFinite(value) && value !== 0) return value;
  }
  return null;
}
function businessCodeOfBody(text) {
  const parsed = parseJson(String(text ?? ""));
  return parsed === null ? null : businessCodeOfPayload(parsed);
}
function isBusinessErrorEnvelope(payload) {
  if (!isPlainObject(payload)) return false;
  if (payload.choices || payload.object || payload.data !== undefined) return false;
  return businessCodeOfPayload(payload) !== null;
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
// TS account/session.ts stampOf/newer（写会话的戳守卫，见偏离条 4）。
function stampOf(session) {
  if (!session || typeof session !== "object") return [0, 0];
  const login = Number(session.loginAtMs ?? session.obtainedAtMs ?? 0);
  const generation = Number(session.generation ?? 0);
  return [Number.isFinite(login) ? login : 0, Number.isFinite(generation) ? generation : 0];
}
function stampNewer(a, b) {
  if (a[0] !== b[0]) return a[0] > b[0];
  return a[1] >= b[1];
}
async function saveSession(host, session, accountId, opts = {}) {
  if (!opts.force) {
    const stored = await storeGet(host, sessionKey(accountId));
    if (stored && !stampNewer(stampOf(session), stampOf(stored))) return false;
  }
  await storeSet(host, sessionKey(accountId), session);
  return true;
}
async function loadSession(host, accountId, regionHint) {
  const raw = await storeGet(host, sessionKey(accountId));
  if (hasTokens(raw)) return raw;
  // 旧行接管只给内置账号（TS loadSession 同款）。
  if (accountId === "workbuddy-cn") {
    const legacy = await storeGet(host, legacySessionKey(regionFrom(regionHint)));
    if (hasTokens(legacy)) {
      await storeSet(host, sessionKey(accountId), legacy);
      return legacy;
    }
  }
  return null;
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
    region: String(session.region ?? pluginRegion),
    loginAtMs: num(session.loginAtMs),
    refreshExpiresAtMs: num(session.refreshExpiresAtMs),
    refreshedAtMs: num(session.refreshedAtMs),
    uid: String(session.uid ?? ""),
    domain: String(session.domain ?? ""),
    enterpriseId: String(session.enterpriseId ?? ""),
    enterpriseName: String(session.enterpriseName ?? ""),
  };
}
// TS auth/session.ts loginHint（含 clearHint 的恢复路径；插件面文案见偏离条 16）。
function loginHintText(region, accountId) {
  void accountId;
  return (
    `还没有登录 WorkBuddy（${regionFrom(region)} 区域）。服务启动时会自己发起登录（把授权链接点一下就行），` +
    `也可以在面板上给这个账号重新登录一次。凭据之后自动刷新。`
  );
}
// TS auth/session.ts jwtUid（不验签，只读 sub）。
function jwtClaimsOf(token) {
  const parts = String(token).split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    return parseJson(base64UrlDecodePure(parts[1]));
  } catch {
    return null;
  }
}
function jwtUid(token) {
  try {
    return String(jwtClaimsOf(token)?.sub ?? "");
  } catch {
    return "";
  }
}
function jwtExpMs(token) {
  try {
    const exp = Number(jwtClaimsOf(token)?.exp ?? 0);
    return Number.isFinite(exp) && exp > 0 ? Math.floor(exp * 1000) : 0;
  } catch {
    return 0;
  }
}
// TS auth/session.ts normalizeEpoch：秒与毫秒归一到毫秒。
function normalizeEpochMs(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n > 1e11 ? Math.floor(n) : Math.floor(n * 1000);
}
function accountIdOf(arg, dflt = "workbuddy-cn") {
  if (typeof arg === "string" && arg) return arg;
  return String(arg?.accountId ?? arg?.id ?? dflt);
}
function accountIdOfReq(req) {
  return String(
    req?.accountId ?? req?.account?.id ?? req?.accountRef?.id ?? req?.accountRef?.accountId ?? "workbuddy-cn",
  );
}
// TS auth/session.ts workbuddySessionFrom：刷新答复 → 新会话（token 在 data.data 或 data）。
function sessionFromRefreshBody(body, session, host) {
  const data = body?.data?.data ?? body?.data ?? {};
  const token = String(data.accessToken ?? "");
  if (!token) {
    throw new WbError(
      "refresh returned no token",
      `WorkBuddy 刷新没有返回 token：${scrubForClient(JSON.stringify(body ?? ""), 200)}`,
      503,
    );
  }
  return {
    ...session,
    accessToken: token,
    refreshToken: String(data.refreshToken ?? session.refreshToken),
    generation: num(session.generation) + 1,
    expiresAtMs: jwtExpMs(token) || num(session.expiresAtMs),
    refreshExpiresAtMs: normalizeEpochMs(data.refreshExpiresAt) || num(session.refreshExpiresAtMs),
    refreshedAtMs: nowOf(host),
  };
}

// vendorProbe 四态（provider-kinds.ts）。
const vendorOk = (host, value) => ({ state: "ok", value, at: nowOf(host) });
const vendorUnauthorized = (host, message) => ({ state: "unauthorized", message, at: nowOf(host) });
const vendorFailed = (host, message) => ({ state: "failed", message, at: nowOf(host) });
const vendorMissing = (host) => ({ state: "missing", at: nowOf(host) });

// TS upstream/device-identity.ts：盐在 store、没有时生成一次并落下（偏离条 5）。
async function deviceSaltOf(host) {
  const stored = await storeGet(host, SALT_KEY);
  const salt = typeof stored?.salt === "string" ? stored.salt : "";
  if (salt.length >= 32) return salt;
  const bytes = await randomBytesOf(host, 32);
  const fresh = bytesToHex(bytes);
  try {
    await storeSet(host, SALT_KEY, { salt: fresh });
  } catch {
    // 落不下就用这一程的盐（设备 id 会在重启后变，这只影响指纹面）。
  }
  return fresh;
}
function asUuidOf(bytes) {
  const b = [...bytes.slice(0, 16)];
  while (b.length < 16) b.push(0);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = bytesToHex(b);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
// TS deriveDeviceIdentity(accountId, salt).machineId（本插件只用 machineId 那一格）。
async function deriveDeviceIdOf(host, uid) {
  if (!uid) return undefined;
  const salt = await deviceSaltOf(host);
  const digest = await hmacSha256DigestOf(host, salt, `${uid}:id`);
  return asUuidOf(digest);
}

// ---------------------------------------------------------------------------
// 身份头（TS auth/http.ts 的平移；头序与拼法照 TS，值面随机源走宿主）
// ---------------------------------------------------------------------------
async function authHeadersOf(host, region) {
  const version = await desktopVersionOf(host, region);
  return {
    "Content-Type": "application/json",
    Accept: "application/json, text/plain, */*",
    "User-Agent": `WorkBuddy/${version}`,
    "X-No-Authorization": "true",
    "X-No-User-Id": "true",
    "X-No-Enterprise-Id": "true",
    "X-No-Department-Info": "true",
  };
}
function hostOf(base) {
  try {
    return new URL(base).host;
  } catch {
    return "";
  }
}
// TS accountHeaders：账号自身 API 的头。chat 面不带设备 id（TS 在此删，chatHeaders 本就不带）。
async function accountHeadersOf(host, session, opts = {}) {
  const deviceId = opts.chat ? undefined : await deriveDeviceIdOf(host, String(session.uid ?? ""));
  const headers = {
    Accept: "application/json",
    "Content-Type": "application/json",
    Authorization: `Bearer ${session.accessToken}`,
    "X-User-Id": session.uid || "anonymous",
    "X-Domain": session.domain,
    ...(deviceId ? { "X-Device-Id": deviceId } : {}),
    ...enterpriseHeadersOf(session),
  };
  return headers;
}
// TS acpConnectionIdFor：sha256("acp:<conversationId>") → uuidv7 形。
async function acpConnectionIdForOf(host, conversationId) {
  const digest = await sha256DigestOf(host, `acp:${conversationId}`);
  const hex = bytesToHex(digest);
  const version = ((digest[6] & 0x07) | 0x07).toString(16);
  const variant = ((digest[7] & 0x03) | 0x08).toString(16);
  const id = `${hex.slice(0, 12)}${version}${hex.slice(13, 16)}${variant}${hex.slice(17, 32)}`;
  return `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
}
// TS chatHeaders：桌面端重建后的全套头（buildVlmGatewayHeaders + applyGatewayHeaders + trace 家族）。
async function chatHeadersOf(host, session, opts = {}) {
  const region = regionFrom(opts.region ?? session?.region ?? pluginRegion);
  const version = await desktopVersionOf(host, region);
  const trace = await randomHexOf(host, 16);
  const span = await randomHexOf(host, 8);
  const parentSpan = await randomHexOf(host, 8);
  const messageId = await uuidv4Of(host);
  const requestId = await uuidv4Of(host);
  const conversationId = opts.conversationId ?? (await uuidv7Of(host));
  const turnRequestId = opts.turnRequestId ?? (await uuidv7HexOf(host));
  const headers = {
    ...(session.uid ? { "X-User-Id": session.uid } : {}),
    ...enterpriseHeadersOf(session),
    ...(session.domain ? { "X-Domain": session.domain } : {}),
    "X-Product": "SaaS",
    "X-IDE-Type": "WorkBuddy",
    "X-IDE-Name": "WorkBuddy",
    "X-IDE-Version": version,
    "X-Private-Data": "true",
    "User-Agent": await mainUserAgentOf(host, region),
    Accept: "application/json",
    "Content-Type": "application/json",
    "x-requested-with": "XMLHttpRequest",
    "X-Conversation-ID": conversationId,
    "X-Conversation-Request-ID": turnRequestId,
    "acp-connection-id": await acpConnectionIdForOf(host, conversationId),
    "X-Conversation-Message-ID": messageId,
    "X-Request-ID": requestId,
    "X-Agent-Intent": "craft",
    "X-Agent-Purpose": "conversation",
    "X-Agent-Type": "main",
    "X-Agent-Runtime": "local-agent",
    "x-codebuddy-request": "1",
    traceparent: `00-${trace}-${span}-01`,
    b3: `${trace}-${span}-1-${await randomHexOf(host, 8)}`,
    "X-B3-TraceId": trace,
    "X-B3-ParentSpanId": parentSpan,
    "X-B3-SpanId": span,
    "X-B3-Sampled": "1",
    "X-Trace-ID": trace,
    "Accept-Encoding": "identity",
    Authorization: `Bearer ${session.accessToken}`,
  };
  const modelId = String(opts.model ?? opts.modelId ?? "");
  if (modelId.startsWith("custom:") || modelId.startsWith("custom-local:")) {
    delete headers["X-Private-Data"];
    delete headers["X-Agent-Intent"];
  }
  return headers;
}
// TS auth/http.ts chatBase：WORKBUDDY_CHAT_BASE 覆写优先，否则会话域名（或区默认域）。
async function chatBaseOf(host, session, region) {
  const override = bareHost(await cfgString(host, "WORKBUDDY_CHAT_BASE", ""));
  if (override) return override;
  const cloud = endpointOfCloud(session?.domain);
  if (cloud) return cloud;
  const eps = await endpointsOf(host, regionFrom(session?.region ?? region));
  return eps.base;
}
// TS api.ts apiBase：账号自身 API 的根（覆写时 accountHost 为 null 不警告——插件面无此警告面）。
async function apiBaseOf(host, session, region) {
  const override = bareHost(await cfgString(host, "WORKBUDDY_CHAT_BASE", ""));
  if (override) return override;
  const cloud = endpointOfCloud(session?.domain);
  if (cloud) return cloud;
  const eps = await endpointsOf(host, regionFrom(session?.region ?? region));
  return eps.base;
}

// TS auth/http.ts requestJson：解析答复体，非 JSON 落 {raw: 前 300 字}。
// 30s 超时不可强制（偏离条 2），由宿主 fetch 上限承担。
async function requestJsonOf(host, url, init = {}) {
  const r = await host.http.fetch(url, {
    method: init.method ?? "GET",
    headers: init.headers,
    body: init.body,
  });
  const text = respText(r);
  let body = parseJson(text);
  if (body === null) body = text ? { raw: text.slice(0, 300) } : null;
  return { status: respStatus(r), body };
}
// TS api.ts workbuddyApi：账号自身 API 的统一调用（UA 立 WorkBuddy）。
// 网络失败不抛：status 0 + {msg}（TS 同款，调用方按「没答上来」处理）。
async function workbuddyApiOf(host, session, region, path, method, payload) {
  try {
    const base = await apiBaseOf(host, session, region);
    const headers = { ...(await accountHeadersOf(host, session)), "User-Agent": "WorkBuddy" };
    const r = await host.http.fetch(`${base}${path}`, {
      method,
      headers,
      body: method === "POST" ? JSON.stringify(payload ?? {}) : undefined,
    });
    const text = respText(r);
    let body = parseJson(text);
    if (body === null) body = text ? { raw: text.slice(0, 300) } : { raw: "" };
    if (!text) body = null;
    return { status: respStatus(r), body };
  } catch (e) {
    return { status: 0, body: { msg: e instanceof Error ? e.message : String(e) } };
  }
}
// TS api.ts dataOf：成功答复的外壳在 data 里。
function dataOf(body) {
  return body && typeof body === "object" && "data" in body ? body.data : body;
}
async function clientTokenOf(host) {
  return `u-${await uuidv4Of(host)}`;
}

// ---------------------------------------------------------------------------
// health（TS health.ts + credits.ts + resources.ts 的平移，顺序照 TS：签到状态 → 账本）
// ---------------------------------------------------------------------------
async function fetchCreditsProbe(host, accountId, regionHint) {
  const session = await loadSession(host, accountId, regionHint);
  if (!session) return vendorMissing(host);
  const region = regionFrom(session.region ?? regionHint);
  try {
    const res = await workbuddyApiOf(host, session, region, "/v2/billing/meter/checkin-activity-status", "POST", undefined);
    if (res.status === 401 || res.status === 403) {
      return vendorUnauthorized(host, `上游拒绝了这把令牌（HTTP ${res.status}）`);
    }
    if (res.status !== 200) return vendorFailed(host, `上游答了 HTTP ${res.status}`);
    const data = dataOf(res.body);
    if (!data) return vendorFailed(host, "上游的答复里没有数据");
    return vendorOk(host, {
      daily: Number(data.daily_credit ?? 0),
      today: Number(data.today_credit ?? 0),
      total: Number(data.total_credits ?? 0),
      streakDays: Number(data.streak_days ?? 0),
      checkedIn: data.today_checked_in === true,
    });
  } catch (e) {
    return vendorFailed(host, `问不到签到状态：${e instanceof Error ? e.message : String(e)}`);
  }
}
// TS resources.ts localTime：平台时间是东八区字面量，必须钉 +08:00。
function localTimeMs(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  if (typeof value !== "string" || !value.trim()) return 0;
  const t = Date.parse(value.trim().replace(" ", "T") + "+08:00");
  return Number.isFinite(t) ? t : 0;
}
function parseLotsOf(packagesData) {
  const data = dataOf(packagesData);
  const accounts = Array.isArray(data?.Accounts) ? data.Accounts : [];
  const lots = [];
  for (const a of accounts) {
    if (!a) continue;
    lots.push({
      id: String(a.ResourceId ?? ""),
      name: String(a.PackageName ?? ""),
      remaining: num(a.CycleCapacityRemain),
      size: num(a.CycleCapacitySize),
      expiresAt: localTimeMs(a.ExpiredTime),
      cycleEndsAt: localTimeMs(a.CycleEndTime),
      active: num(a.Status) === 0,
    });
  }
  return lots;
}
// TS resources.ts parseWorkBuddyResources（纯函数：summary 体 + packages 体 → 账本）。
function parseResourcesOf(summaryData, packagesData = null) {
  const summary = dataOf(summaryData);
  const groups = [];
  const raw = Array.isArray(summary?.CreditGroups) ? summary.CreditGroups : [];
  for (const g of raw) {
    if (!g) continue;
    groups.push({
      kind: String(g.Kind ?? ""),
      name: String(g.Name ?? ""),
      total: num(g.CycleTotalCapacity),
      remaining: num(g.CycleRemainCapacity),
      used: num(g.CycleUsedCapacity),
      packages: num(g.TotalCount),
    });
  }
  const left = groups.reduce((sum, g) => sum + g.remaining, 0);
  const given = summary?.TotalCredits;
  const total = given === undefined || given === null || given === "" ? left : num(given);
  return {
    total,
    plan: String(summary?.SubscriptionPackageName ?? ""),
    paid: summary?.IsPaidUser === true,
    groups,
    lots: parseLotsOf(packagesData),
  };
}
async function fetchResourcesProbe(host, accountId, regionHint) {
  const session = await loadSession(host, accountId, regionHint);
  if (!session) return vendorMissing(host);
  const region = regionFrom(session.region ?? regionHint);
  const call = (path, body) => workbuddyApiOf(host, session, region, path, "POST", body ?? {});
  let summary;
  try {
    summary = await call(SUMMARY_PATH, {});
  } catch (e) {
    return vendorFailed(host, `问不到账本：${e instanceof Error ? e.message : String(e)}`);
  }
  if (!summary) return vendorFailed(host, "账本查询没有答复");
  if (summary.status === 401 || summary.status === 403) {
    return vendorUnauthorized(host, `上游拒绝了这把令牌（HTTP ${summary.status}）`);
  }
  if (summary.status !== 200) return vendorFailed(host, `上游答了 HTTP ${summary.status}`);
  const data = dataOf(summary.body);
  if (!data) return vendorFailed(host, "上游的答复里没有数据");
  const codes = Array.isArray(data.Packages)
    ? data.Packages.map((p) => p?.PackageCode).filter((c) => typeof c === "string" && c !== "")
    : [];
  let packagesData = null;
  if (codes.length) {
    try {
      const res = await call(PACKAGES_PATH, { PageNumber: 1, PageSize: 50, PackageCodes: codes, Status: [] });
      if (res && res.status === 200) packagesData = res.body;
    } catch {
      packagesData = null;
    }
  }
  // 企业额度：个人 summary 无 packages 且是企业账号时，读企业用量接口（失败静默维持现状）。
  if (!codes.length && String(session.enterpriseId ?? "").trim()) {
    try {
      const ent = await call("/v2/billing/meter/get-enterprise-user-usage", {});
      if (ent && ent.status === 200) {
        const ed = dataOf(ent.body);
        if (ed && (ed.limitNum !== undefined || ed.credit !== undefined)) {
          const limit = num(ed.limitNum);
          const usedAmt = num(ed.credit);
          const remainingAmt = Math.max(0, limit - usedAmt);
          return vendorOk(host, {
            total: limit,
            plan: String(ed.SubscriptionPackageName ?? ed.enterpriseName ?? session.enterpriseName ?? ""),
            paid: ed.IsPaidUser === true,
            groups: [
              {
                kind: "credits",
                name: String(session.enterpriseName ?? "") || "企业额度",
                total: limit,
                remaining: remainingAmt,
                used: usedAmt,
                packages: 0,
              },
            ],
            lots: [],
          });
        }
      }
    } catch {
      // 读不到则维持个人账本现状，不报错。
    }
  }
  return vendorOk(host, parseResourcesOf(data, packagesData));
}
// health 钩子（TS health.ts WorkBuddySnapshotEntry 的写入形 {credits, resources}）。
function makeProbe(state, message, extra = {}) {
  return { state, views: extra.views ?? [], recoverAt: extra.recoverAt ?? null, message };
}

// quotaProbe 钩子（TS kind.ts workbuddyQuotas 的平移，统一形状 §3.1）。
// health 退役：老 health 导出删除，额度面走 quotaProbe；签到格 checkedIn 不进额度面。
// health 钩子（TS health.ts WorkBuddySnapshotEntry 的写入形 {credits, resources}）。
export async function health(accountRef) {
  const host = currentHost();
  const accountId = accountIdOf(accountRef);
  const regionHint = typeof accountRef === "object" && accountRef !== null ? accountRef.region : undefined;
  if (!host) return { credits: null, resources: vendorMissing({ now: () => Date.now() }) };
  try {
    const credits = await fetchCreditsProbe(host, accountId, regionHint);
    const resources = await fetchResourcesProbe(host, accountId, regionHint);
    return {
      credits: credits.state === "ok" ? credits.value : null,
      resources,
    };
  } catch (e) {
    logWarn(host, `[workbuddy] health ${accountId}: ${e instanceof Error ? e.message : String(e)}`);
    return { credits: null, resources: vendorMissing(host) };
  }
}

export async function quotaProbe(accountRef) {
  const host = currentHost();
  const accountId = accountIdOf(accountRef);
  const regionHint = typeof accountRef === "object" && accountRef !== null ? accountRef.region : undefined;
  if (!host) return makeProbe("unknown", "宿主未绑定 host，无法查询 WorkBuddy 额度");
  const resources = await fetchResourcesProbe(host, accountId, regionHint);
  if (resources.state === "missing") return makeProbe("missing", "还没有登录 WorkBuddy，无法查询额度");
  if (resources.state === "unauthorized") return makeProbe("unauthorized", resources.message);
  if (resources.state === "failed") return makeProbe("unknown", `未能查询 WorkBuddy 额度：${resources.message}`);
  const value = resources.value;
  const lots = (value.lots ?? []).map((lot, index) => ({
    id: lot.id || `wb-lot-${index}`,
    sourceLabel: lot.name || `批次 ${index + 1}`,
    remaining: num(lot.remaining),
    expiresAt: num(lot.expiresAt),
    status: lot.active === false ? "已失效" : num(lot.remaining) > 0 ? "有效" : "已失效",
  }));
  const used = (value.groups ?? []).reduce((sum, g) => sum + num(g.used), 0);
  const groupSummary = (value.groups ?? []).map((g) => `${g.name || g.kind}：${num(g.remaining)}`).join("，");
  const note = [value.plan, groupSummary].filter(Boolean).join("（") + (groupSummary ? "）" : "");
  const balance = {
    available: num(value.total),
    total: num(value.total),
    used,
    unit: "credits",
    lots,
    nextExpiryAt: lots.map((l) => l.expiresAt).filter((at) => at > 0).sort((a, b) => a - b)[0] ?? 0,
    expiring: lots.filter((l) => l.expiresAt > 0).reduce((sum, l) => sum + l.remaining, 0),
    note,
  };
  if (num(value.total) <= 0) {
    const emptyLots = lots.filter((l) => l.remaining <= 0).map((l) => l.sourceLabel).join("、");
    return makeProbe("no_quota", `WorkBuddy 额度已用尽：${emptyLots ? `空批次：${emptyLots}` : "套餐额度与加油包均为 0"}`, { views: [{ balance }] });
  }
  return makeProbe("ok", "WorkBuddy 额度已取到", { views: [{ balance }] });
}

// credential 钩子（TS credential.ts 的平移：test 问签到状态，refresh 只报状态不换令牌）。
export const credential = {
  async test(accountRef) {
    const host = currentHost();
    if (!host) throw new WbError("宿主未绑定 host，无法读取签到状态", "config", 500);
    const accountId = accountIdOf(accountRef);
    const regionHint = typeof accountRef === "object" && accountRef !== null ? accountRef.region : undefined;
    const credits = await fetchCreditsProbe(host, accountId, regionHint);
    if (credits.state !== "ok") {
      return { ok: false, message: credits.state === "unauthorized" ? credits.message : "无法读取签到状态" };
    }
    return { ok: true, message: `可用，今日已签到：${credits.value.checkedIn ? "是" : "否"}` };
  },
  async refresh(accountRef) {
    const host = currentHost();
    if (!host) throw new WbError("宿主未绑定 host，无法读取会话", "config", 500);
    const accountId = accountIdOf(accountRef);
    const regionHint = typeof accountRef === "object" && accountRef !== null ? accountRef.region : undefined;
    const session = await loadSession(host, accountId, regionHint);
    if (!session) return { ok: false, message: "未登录，请在面板上登录一次", generation: 0 };
    return { ok: true, message: `会话由服务定时刷新（第 ${num(session.generation)} 代）`, generation: num(session.generation) };
  },
};

// ---------------------------------------------------------------------------
// 目录（TS models.ts 的纯函数面 + catalog-store.ts 的存储面 + transport.ts 的抓取面）
// ---------------------------------------------------------------------------
function isChatModel(id) {
  if (!id) return false;
  if (NON_CHAT_MODELS.has(id)) return false;
  if (NON_CHAT_PREFIXES.some((p) => id.startsWith(p))) return false;
  if (NON_CHAT_SUFFIXES.some((s) => id.endsWith(s))) return false;
  return true;
}
function workBuddyFallbackModels() {
  return CN_MODELS.filter((m) => isChatModel(m.id) && !BROKEN_MODELS.has(m.id));
}
function workbuddyGlobalFallbackModels() {
  return GLOBAL_MODELS.filter((m) => isChatModel(m.id) && !BROKEN_MODELS.has(m.id));
}
function fallbackModelsOf(region) {
  return regionFrom(region) === "global" ? workbuddyGlobalFallbackModels() : workBuddyFallbackModels();
}
function fallbackByIdOf(region) {
  return regionFrom(region) === "global" ? GLOBAL_BY_ID : CN_BY_ID;
}
function workbuddyLabelOf(m) {
  if (m.credits === null) return m.display_name;
  const rate = m.credits === 0 ? "免费" : `${m.credits}×`;
  return `${m.display_name} ${rate}`;
}
// TS models.ts parseReasoning：只记上游真说了的字段（裸 effort 只落 defaultEffort）。
function parseReasoningOf(reasoning) {
  if (!reasoning || typeof reasoning !== "object") return {};
  const out = {};
  const listed = reasoning.supportedEfforts;
  const fixed = reasoning.effort;
  if (Array.isArray(listed) && listed.length) out.efforts = listed.map(String);
  const chosen = reasoning.defaultEffort ?? fixed;
  if (typeof chosen === "string" && chosen.trim()) out.defaultEffort = chosen.trim();
  if (typeof reasoning.canDisableThinking === "boolean") out.canDisableThinking = reasoning.canDisableThinking;
  return out;
}
// TS models.ts parseCredits："x0.51 credits" → 0.51；空串是「没说」不是 0。
function parseCreditsOf(raw) {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : undefined;
  let text = String(raw ?? "").trim();
  if (!text) return undefined;
  text = text.replace(/\s*credits\s*$/i, "").trim();
  text = text.replace(/^x/i, "").replace(/x\s*$/i, "").trim();
  if (!text) return undefined;
  const n = Number(text);
  return Number.isFinite(n) ? n : undefined;
}
const creditsOf = parseCreditsOf;
const REASONING_EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"];
// 上游 OFF_TAKEN 实测：这两 id 即使 onlyReasoning 也带 none 档。
const OFF_TAKEN_MODELS = new Set(["deepseek-v4.1-flash", "deepseek-v4.1-flash-sg"]);
function effortsOf(item) {
  const reasoning = item?.reasoning && typeof item.reasoning === "object" ? item.reasoning : {};
  let base = [];
  if (Array.isArray(reasoning.supportedEfforts) && reasoning.supportedEfforts.length) {
    base = reasoning.supportedEfforts.map((v) => String(v).trim()).filter(Boolean);
  } else if (item?.supportsReasoning === true) {
    base = ["low", "high", "max"];
    const fixed = typeof reasoning.effort === "string" ? reasoning.effort.trim().toLowerCase() : "";
    if (fixed && REASONING_EFFORT_ORDER.includes(fixed) && !base.includes(fixed)) base.push(fixed);
    base.sort((a, b) => REASONING_EFFORT_ORDER.indexOf(a) - REASONING_EFFORT_ORDER.indexOf(b));
  }
  const id = String(item?.id ?? "");
  const canDisable = reasoning.canDisableThinking;
  const noneWanted = (canDisable !== false && !item?.onlyReasoning && (base.length > 0 || item?.supportsReasoning === true)) || OFF_TAKEN_MODELS.has(id);
  if (noneWanted && !base.includes("none")) {
    base = ["none", ...base];
  }
  return base;
}
function modelMetaOf(item) {
  const entry = {};
  if (typeof item.name === "string" && item.name.trim()) entry.display_name = item.name;
  const credits = creditsOf(item.credits);
  if (credits !== undefined) entry.credits = credits;
  const context = item.maxInputTokens ?? item.contextWindow?.defaultLength;
  if (typeof context === "number") entry.context = context;
  if (typeof item.maxOutputTokens === "number") entry.maxOutput = item.maxOutputTokens;
  if (typeof item.supportsImages === "boolean") entry.vision = item.supportsImages;
  // 国际区 glm-5.3/glm-5.2 vision 强制 false（上游实测国际区吞图）；国内不强制。
  if (pluginRegion === "global" && (item.id === "glm-5.3" || item.id === "glm-5.2")) entry.vision = false;
  if (typeof item.supportsToolCall === "boolean") entry.tools = item.supportsToolCall;
  if (typeof item.supportsReasoning === "boolean") entry.reasoning = item.supportsReasoning;
  if (typeof item.onlyReasoning === "boolean") entry.onlyReasoning = item.onlyReasoning;
  const efforts = effortsOf(item);
  if (efforts.length) entry.efforts = efforts;
  const reasoning = item.reasoning && typeof item.reasoning === "object" ? item.reasoning : {};
  const chosen = reasoning.defaultEffort ?? reasoning.effort;
  if (typeof chosen === "string" && chosen.trim() && efforts.includes(chosen.trim())) {
    entry.defaultEffort = chosen.trim();
  }
  if (typeof reasoning.canDisableThinking === "boolean") entry.canDisableThinking = reasoning.canDisableThinking;
  if (typeof item.temperature === "number") entry.temperature = item.temperature;
  const topP = item.topP ?? item.top_p;
  if (typeof topP === "number") entry.topP = topP;
  return entry;
}
// 上游 priceOf：折扣命中时整日折扣取折后价（rateWas=原价，只存内部行）；按小时折扣恒全价绝不免费。
function applyPromotionsOf(meta, promotions, nowMs) {
  if (!Array.isArray(promotions) || !promotions.length) return;
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  for (const [id, entry] of Object.entries(meta)) {
    const base = entry.credits;
    const hits = promotions.filter((p) => {
      if (!p || typeof p !== "object") return false;
      if (p.kind !== "discount") return false;
      if (!Array.isArray(p.modelIds) || !p.modelIds.includes(id)) return false;
      if (p.enabled === false) return false;
      const sched = p.schedule && typeof p.schedule === "object" ? p.schedule : null;
      const fromRaw = sched?.validFrom ?? p.validFrom;
      const untilRaw = sched?.validUntil ?? p.validUntil;
      const from = fromRaw !== undefined && fromRaw !== null ? Date.parse(fromRaw) : NaN;
      const until = untilRaw !== undefined && untilRaw !== null ? Date.parse(untilRaw) : NaN;
      if (Number.isFinite(from) && now < from) return false;
      if (Number.isFinite(until) && now >= until) return false;
      return true;
    });
    if (!hits.length) continue;
    if (hits.some((p) => Array.isArray(p.schedule?.daily) && p.schedule.daily.length)) {
      // 按小时折扣：价格=base（全价）；base 缺失则无价，不写 credits。
      if (base === undefined) delete entry.credits;
      continue;
    }
    let best;
    for (const p of hits) {
      let cand;
      const discRaw = p.discount?.discountedCredits ?? p.discountedCredits;
      if (discRaw !== undefined && discRaw !== null && String(discRaw).trim() !== "") {
        cand = creditsOf(String(discRaw).replace(/x\s*$/i, ""));
      }
      const factorRaw = p.discount?.factor ?? p.factor;
      if (cand === undefined && typeof factorRaw === "number" && base !== undefined) cand = factorRaw * base;
      if (cand !== undefined && (best === undefined || cand < best)) best = cand;
    }
    if (best !== undefined) {
      entry.credits = best;
      if (base !== undefined && base > best) entry.rateWas = base;
    }
  }
}
// TS models.ts parseRemoteCatalog：ids 在 agents[].models 最长那一份，meta 全文 walk。
function parseRemoteCatalogOf(payload, nowMs) {
  if (!payload || typeof payload !== "object") return null;
  const data = payload.data ?? payload;
  const agents = Array.isArray(data?.agents) ? data.agents : [];
  const lists = agents
    .filter((a) => Array.isArray(a?.models))
    .map((a) => a.models)
    .filter((l) => l.length);
  const best = [...lists].sort((a, b) => b.length - a.length)[0];
  const ids = [];
  const seen = new Set();
  for (const id of best ?? []) {
    if (typeof id !== "string" || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  const hasCli = ids.length > 0;
  const meta = {};
  const walk = (node) => {
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (!node || typeof node !== "object") return;
    const models = node.models;
    if (Array.isArray(models) && models[0] && typeof models[0] === "object" && models[0].id) {
      for (const item of models) {
        const id = String(item.id ?? "").trim();
        if (!id) continue;
        meta[id] = { ...(meta[id] ?? {}), ...modelMetaOf(item) };
      }
    }
    for (const value of Object.values(node)) walk(value);
  };
  walk(payload);
  applyPromotionsOf(meta, data?.modelPromotions ?? payload?.modelPromotions, Number.isFinite(nowMs) ? nowMs : Date.now());
  // custom: 模型（/v3/config 顶层 models[] 对象里、不在 cli agent 列表者）追加在列表后。
  const customIds = [];
  const topModels = Array.isArray(data?.models) ? data.models : [];
  for (const item of topModels) {
    if (!item || typeof item !== "object") continue;
    const id = String(item.id ?? "").trim();
    if (!id.startsWith("custom:") || seen.has(id)) continue;
    seen.add(id);
    customIds.push(id);
    ids.push(id);
  }
  if (!hasCli && !customIds.length) return null;
  return { ids, meta, hasCli, customIds };
}
function withoutUndefinedOf(entry) {
  const out = {};
  for (const [key, value] of Object.entries(entry)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}
// TS models.ts mergeWorkBuddyCatalog：表里有的留全字段（上游只覆盖真说了的），没有的按缺省补。
function mergeCatalogOf(ids, meta = {}, region) {
  const byId = fallbackByIdOf(region ?? pluginRegion);
  const r = regionFrom(region ?? pluginRegion);
  const out = [];
  const seen = new Set();
  for (const id of ids) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const known = byId.get(id);
    const extra = withoutUndefinedOf(meta[id] ?? {});
    if (!known) {
      const entry = {
        id,
        display_name: extra.display_name ?? id,
        credits: extra.credits ?? null,
        context: extra.context ?? 200000,
        maxOutput: extra.maxOutput ?? 8192,
        vision: extra.vision ?? true,
        tools: extra.tools ?? true,
        reasoning: extra.reasoning ?? false,
        onlyReasoning: extra.onlyReasoning ?? false,
        efforts: extra.efforts ?? [],
        ...(extra.defaultEffort !== undefined ? { defaultEffort: extra.defaultEffort } : {}),
        ...(extra.canDisableThinking !== undefined ? { canDisableThinking: extra.canDisableThinking } : {}),
        ...(extra.temperature !== undefined ? { temperature: extra.temperature } : {}),
        ...(extra.topP !== undefined ? { topP: extra.topP } : {}),
        ...(extra.rateWas !== undefined ? { rateWas: extra.rateWas } : {}),
      };
      if (r === "global" && (id === "glm-5.3" || id === "glm-5.2")) entry.vision = false;
      out.push(entry);
      continue;
    }
    const merged = { ...known, ...extra, id, display_name: extra.display_name ?? known.display_name };
    if (r === "global" && (id === "glm-5.3" || id === "glm-5.2")) merged.vision = false;
    out.push(merged);
  }
  return out;
}
// TS models.ts curateCatalog：裁掉非对话/别名/坏模型，extra（实测能答的表内模型）同门进。
function curateCatalogOf(remote, extra = [], region) {
  const out = [];
  const seen = new Set();
  for (const id of [...remote.ids, ...extra]) {
    if (!id || seen.has(id)) continue;
    if (!isChatModel(id)) continue;
    if (BROKEN_MODELS.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return mergeCatalogOf(out, remote.meta, region);
}
// TS models.ts EFFORT_LEVELS + clampEffort（向下钳；无档位表时 xhigh/max 落 high）。
const EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"];
function clampEffort(requested, supported) {
  if (!requested) return undefined;
  const wanted = requested.toLowerCase();
  if (!supported.length) {
    return wanted === "max" || wanted === "xhigh" ? "high" : wanted;
  }
  if (wanted === "none") return supported.includes("none") ? "none" : supported[0];
  const order = EFFORT_LEVELS;
  const index = order.indexOf(wanted);
  if (index < 0) return supported[0];
  for (let i = index; i >= 0; i--) {
    if (supported.includes(order[i])) return order[i];
  }
  return supported[0];
}
const catalogByRegion = new Map();
function workbuddyModelListOf(region) {
  return catalogByRegion.get(region) ?? fallbackModelsOf(region);
}
function setWorkbuddyModelListOf(models, region) {
  catalogByRegion.set(region, models);
}
// 发布序：cn 兜底表序优先、表外新模型按抓到序追加在其后（BROKEN/非 chat 仍裁）；global 抓到发布、抓不到回落兜底。
function publishListOf(region) {
  const r = regionFrom(region);
  const fetched = workbuddyModelListOf(r);
  const fallback = fallbackModelsOf(r);
  if (r !== "cn") return fetched.length ? fetched : fallback;
  const fetchedById = new Map(fetched.map((model) => [model.id, model]));
  const fallbackIds = new Set(fallback.map((m) => m.id));
  const head = fallback.map((model) => fetchedById.get(model.id) ?? model);
  const tail = fetched.filter(
    (m) => !fallbackIds.has(m.id) && isChatModel(m.id) && !BROKEN_MODELS.has(m.id),
  );
  return [...head, ...tail];
}
// TS models.ts workbuddyCatalogModels → CatalogModel 形。
function catalogModelsOf(models) {
  return models.map((m) => ({
    id: m.id,
    displayName: workbuddyLabelOf(m),
    reasoning: m.reasoning,
    toolCall: m.tools,
    contextWindow: m.context,
    maxOutputTokens: m.maxOutput,
    ...(Array.isArray(m.efforts) && m.efforts.length ? { effortOptions: [...m.efforts] } : {}),
    ...(m.credits === null ? {} : { credits: m.credits }),
  }));
}
// TS catalog-store.ts readStoredCatalog/writeStoredCatalog（值形见偏离条 7）。
async function readStoredCatalogOf(host, region) {
  const row = await storeGet(host, catalogKey(region));
  if (!row || typeof row !== "object") return null;
  const models = Array.isArray(row.models) ? row.models : Array.isArray(row.data?.models) ? row.data.models : null;
  if (!models || !models.length) return null;
  return { models, at: Number(row.at ?? row.data?.at ?? 0) };
}
async function writeStoredCatalogOf(host, models, region, at) {
  const when = at ?? nowOf(host);
  await storeSet(host, catalogKey(region), { models, at: when });
  setWorkbuddyModelListOf(models, region);
  return { models, at: when };
}
async function fetchCatalogOf(host, accountId, regionHint, opts = {}) {
  const region = regionFrom(regionHint);
  const stored = await readStoredCatalogOf(host, region);
  const ttlMs = await cfgNumber(host, "WORKBUDDY_CATALOG_TTL_MS", DEFAULT_CATALOG_TTL_MS);
  if (stored && !opts.force && nowOf(host) - stored.at < ttlMs) return stored.models;
  try {
    const session = await loadSession(host, accountId, regionHint);
    if (!session) return stored?.models ?? null;
    const base = await chatBaseOf(host, session, region);
    const r = await host.http.fetch(`${base}${CONFIG_PATH}`, {
      headers: { ...(await chatHeadersOf(host, session, { region })), "Content-Type": "application/json" },
    });
    if (!respOk(r)) return stored?.models ?? null;
    const remote = parseRemoteCatalogOf(parseJson(respText(r)), nowOf(host));
    if (!remote) return stored?.models ?? null;
    let models;
    if (!remote.hasCli) {
      // 无 cli agent 模型但有 custom: 发布 = 本区兜底表 + custom。
      const fbIds = fallbackModelsOf(region).map((m) => m.id);
      models = mergeCatalogOf([...fbIds, ...remote.customIds], remote.meta, region).filter(
        (m) => isChatModel(m.id) && !BROKEN_MODELS.has(m.id),
      );
    } else {
      models = curateCatalogOf(remote, region === "cn" ? workBuddyFallbackModels().map((m) => m.id) : [], region);
    }
    if (!models.length) return stored?.models ?? null;
    // 企业账号再拉 console 企业模型表里的 custom:（失败静默保持计划模型）。
    if (String(session.enterpriseId ?? "").trim()) {
      try {
        const entId = encodeURIComponent(String(session.enterpriseId));
        const cr = await host.http.fetch(`${base}/console/enterprises/${entId}/config/models`, {
          headers: { ...(await accountHeadersOf(host, session)), ...enterpriseHeadersOf(session) },
        });
        if (respOk(cr)) {
          const cbody = parseJson(respText(cr));
          const carr = Array.isArray(dataOf(cbody)) ? dataOf(cbody) : Array.isArray(cbody?.data?.models) ? cbody.data.models : [];
          const cmeta = {};
          const cids = [];
          for (const item of carr) {
            if (!item || typeof item !== "object") continue;
            const cid = String(item.id ?? "").trim();
            if (!cid.startsWith("custom:")) continue;
            cmeta[cid] = modelMetaOf(item);
            cids.push(cid);
          }
          const have = new Set(models.map((m) => m.id));
          const extraModels = mergeCatalogOf(cids.filter((id) => !have.has(id)), cmeta, region).filter(
            (m) => isChatModel(m.id) && !BROKEN_MODELS.has(m.id),
          );
          models = [...models, ...extraModels];
        }
      } catch {
        // 静默：保持已计划模型。
      }
    }
    await writeStoredCatalogOf(host, models, region);
    return models;
  } catch {
    return stored?.models ?? null;
  }
}
// §3 catalogRefresh 面：TS refreshWorkBuddyCatalog(force) 的插件面（单账号区，见偏离条 13）。
// 入参两形都认：catalogRefresh(forceBool) 或 catalogRefresh(accountRef, forceBool|{force})。
export async function catalogRefresh(arg1, arg2) {
  const host = currentHost();
  if (!host) throw new WbError("宿主未绑定 host，无法刷新目录", "config", 500);
  let accountRef = arg1;
  let force = false;
  if (typeof arg1 === "boolean") {
    force = arg1;
    accountRef = undefined;
  } else if (typeof arg2 === "boolean") {
    force = arg2;
  } else if (isPlainObject(arg2)) {
    force = arg2.force === true;
  }
  const accountId = accountIdOf(accountRef);
  const regionHint = typeof accountRef === "object" && accountRef !== null ? accountRef.region : undefined;
  const region = regionFrom(regionHint);
  const models = await fetchCatalogOf(host, accountId, region, { force });
  if (models && models.length) setWorkbuddyModelListOf(models, region);
  return catalogModelsOf(publishListOf(region));
}
// models 钩子（TS kind.ts models 的平移：publishList 按区 → CatalogModel 形；
// region 只从 accountRef.region 读，同步面读不到 store 水合，见偏离条 7）。
export function models(accountRef) {
  const region =
    typeof accountRef === "object" && accountRef !== null ? regionFrom(accountRef.region) : pluginRegion;
  return catalogModelsOf(publishListOf(region));
}
function catalogModelOf(region, modelId) {
  if (!modelId) return null;
  return workbuddyModelListOf(region).find((m) => m.id === modelId) ?? null;
}

// ---------------------------------------------------------------------------
// 帧修复与翻译（TS core/sse-stream.ts 的缓冲面平移 + OpenAI chunk → ir 事件）
// ---------------------------------------------------------------------------
// TS parseLooseJson：字符串内的裸控制字符转义后重试（末帧带用量，严格 parse 会丢帧）。
function parseLooseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    // 落宽松面。
  }
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (inString) {
      if (ch === "\\") {
        out += ch;
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = false;
        out += ch;
        continue;
      }
      const code = ch.charCodeAt(0);
      if (code < 0x20) {
        out += code === 10 ? "\\n" : code === 13 ? "\\r" : code === 9 ? "\\t" : "\\u" + code.toString(16).padStart(4, "0");
        continue;
      }
      out += ch;
      continue;
    }
    if (ch === '"') inString = true;
    out += ch;
  }
  return JSON.parse(out);
}
// 缓冲正文按 TS readSseEvents 的规矩切帧：多行 data 续行拼接、空行派发、注释丢弃；
// 无 data: 前缀的裸行（NDJSON）当独立帧。事件名保留在帧上（译法只认 error 字段，见偏离条 11）。
function splitSseFrames(text) {
  const frames = [];
  let dataLines = [];
  let event = undefined;
  const take = () => {
    if (!dataLines.length) {
      event = undefined;
      return;
    }
    const payload = dataLines.join("\n");
    dataLines = [];
    const ev = event;
    event = undefined;
    frames.push(ev ? { event: ev, data: payload } : { data: payload });
  };
  for (const rawLine of String(text ?? "").split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    if (line === "") {
      take();
      continue;
    }
    if (line.startsWith(":")) continue;
    if (line.startsWith("event:")) {
      event = line.slice(6).trim();
      continue;
    }
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).replace(/^ /, ""));
      continue;
    }
    if (line.startsWith("id:") || line.startsWith("retry:")) continue;
    if (dataLines.length) dataLines.push(line);
    else frames.push({ data: line });
  }
  take();
  return frames;
}
// go dialect/chat.go decodeChatUsage 的同款平移。
function decodeChatUsage(u) {
  const o = isPlainObject(u) ? u : {};
  const usage = {
    Input: num(o.prompt_tokens),
    Output: num(o.completion_tokens),
    CacheRead: 0,
    CacheWrite: num(o.cache_creation_input_tokens),
    Reasoning: 0,
  };
  for (const v of [
    num(o.prompt_tokens_details?.cached_tokens),
    num(o.prompt_cache_hit_tokens),
    num(o.cache_read_input_tokens),
  ]) {
    if (v > 0) {
      usage.CacheRead = v;
      break;
    }
  }
  usage.Reasoning = num(o.completion_tokens_details?.reasoning_tokens);
  if (usage.Reasoning === 0) usage.Reasoning = num(o.prompt_tokens_details?.reasoning_tokens);
  return usage;
}
// go dialect normalizeChatFinish 的同款平移。
function normalizeChatFinish(finish) {
  switch (finish) {
    case "tool_calls":
      return "tool";
    case "content_filter":
      return "filter";
    case "length":
      return "length";
    case "stop":
    case "":
      return "stop";
    default:
      return finish;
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
  return {
    started: false,
    usageSent: false,
    stopped: false,
    errorInfo: null,
    tools: new Map(), // index → {id, name, type, arguments, started}
    agg: { content: [], reasoning: [], usage: null, id: "", finish: "stop" },
  };
}
// 译一帧上游文本为 0..n 个 ir 事件，经 emit(evJson) 逐个回宿主；同时累计 agg（非流折叠面用，
// 累计逻辑照 TS aggregateStream：content/reasoning 拼接、tool name/arguments 按 index 续接）。
function translateFrame(host, state, frameText, emit) {
  if (state.errorInfo) return;
  let payload = String(frameText ?? "").trim();
  if (!payload || payload === "[DONE]") return;
  if (payload.startsWith("data:")) payload = payload.slice(5).replace(/^ /, "").trim();
  if (!payload || payload === "[DONE]") return;
  let m;
  try {
    m = parseLooseJson(payload);
  } catch {
    logWarn(host ?? currentHost(), `[workbuddy] 上游帧不是 JSON，跳过：${payload.slice(0, 80)}`);
    return;
  }
  if (!isPlainObject(m)) {
    logWarn(host ?? currentHost(), `[workbuddy] 上游帧不是 JSON 对象，跳过：${payload.slice(0, 80)}`);
    return;
  }
  // 200 里带 error 的帧：TS aggregateStream 抛错、readOpenAIChunks 也抛——插件面译成 KError 收尾。
  if (m.error) {
    state.errorInfo = {
      text: scrubForClient(
        typeof m.error?.message === "string" ? m.error.message : JSON.stringify(m.error),
        300,
      ),
      code: responsesErrorCode(m.error),
      status: 200,
    };
    emit({ Kind: K.Error, Text: state.errorInfo.text, Code: state.errorInfo.code || "api_error", Status: 200 });
    return;
  }
  // 200 业务错误信封（渠道校验 11128 那类）：只有业务码、没有答复（偏离条 11）。
  if (isBusinessErrorEnvelope(m)) {
    const code = businessCodeOfPayload(m) ?? 0;
    const said = typeof m.msg === "string" ? m.msg : typeof m.message === "string" ? m.message : "";
    state.errorInfo = {
      text: scrubForClient(said, 300) || "upstream rejected the request",
      code: String(code),
      status: 200,
    };
    emit({ Kind: K.Error, Text: state.errorInfo.text, Code: state.errorInfo.code, Status: 200 });
    return;
  }
  if (!state.started) {
    emit({ Kind: K.Start, MsgID: strField(m, "id"), Model: strField(m, "model") });
    state.started = true;
  }
  if (m.id) state.agg.id = String(m.id);
  if (isPlainObject(m.usage)) state.agg.usage = m.usage;
  const choices = Array.isArray(m.choices) ? m.choices : [];
  for (const choice of choices) {
    if (!isPlainObject(choice)) continue;
    const delta = isPlainObject(choice.delta) ? choice.delta : isPlainObject(choice.message) ? choice.message : {};
    const reasoning = strField(delta, "reasoning_content");
    if (reasoning) {
      state.agg.reasoning.push(reasoning);
      emit({ Kind: K.Think, Text: reasoning });
    }
    const content = strField(delta, "content");
    if (content) {
      state.agg.content.push(content);
      emit({ Kind: K.Text, Text: content });
    }
    const calls = Array.isArray(delta.tool_calls) ? delta.tool_calls : [];
    for (const call of calls) {
      if (!isPlainObject(call)) continue;
      const index = typeof call.index === "number" ? call.index : state.tools.size;
      let entry = state.tools.get(index);
      if (!entry) {
        entry = { id: "", type: "function", name: "", arguments: "", started: false };
        state.tools.set(index, entry);
      }
      if (call.id) entry.id = String(call.id);
      if (call.type) entry.type = String(call.type);
      const fn = isPlainObject(call.function) ? call.function : {};
      if (fn.name) entry.name += String(fn.name);
      if (!entry.started && (entry.id || entry.name)) {
        emit({ Kind: K.ToolStart, ID: entry.id, Name: entry.name });
        entry.started = true;
      }
      const argsFrag = typeof fn.arguments === "string" ? fn.arguments : fn.arguments != null ? JSON.stringify(fn.arguments) : "";
      if (argsFrag) {
        entry.arguments += argsFrag;
        emit({ Kind: K.ToolArgs, ID: entry.id, Name: entry.name, Text: argsFrag });
      }
    }
    const fr = strField(choice, "finish_reason");
    if (fr) {
      state.agg.finish = fr;
      if (!state.stopped) {
        emit({ Kind: K.Stop, Stop: normalizeChatFinish(fr) });
        state.stopped = true;
      }
    }
  }
  if (
    isPlainObject(m.usage) &&
    !state.usageSent &&
    ("prompt_tokens" in m.usage || "input_tokens" in m.usage || "total_tokens" in m.usage)
  ) {
    emit({ Kind: K.Usage, Usage: decodeChatUsage(m.usage) });
    state.usageSent = true;
  }
}
// 非流折叠面（TS aggregateStream 的返回形 → 事件序列）：内容拼齐后一次性发出。
function emitAggregate(state, model, emit) {
  const agg = state.agg;
  emit({ Kind: K.Start, MsgID: agg.id || `chatcmpl-${model}`, Model: model });
  const reasoning = agg.reasoning.join("");
  if (reasoning) emit({ Kind: K.Think, Text: reasoning });
  const content = agg.content.join("");
  if (content) emit({ Kind: K.Text, Text: content });
  const calls = [...state.tools.values()];
  for (const entry of calls) {
    emit({ Kind: K.ToolStart, ID: entry.id, Name: entry.name });
    if (entry.arguments) emit({ Kind: K.ToolArgs, ID: entry.id, Name: entry.name, Text: entry.arguments });
  }
  emit({ Kind: K.Stop, Stop: calls.length ? "tool" : normalizeChatFinish(agg.finish) });
  if (agg.usage) emit({ Kind: K.Usage, Usage: decodeChatUsage(agg.usage) });
}

// 整段响应文本 → ir 事件（forward 的事件面：流式逐帧译、非流式折叠聚合）。
// forward 与测试辅助共用这一入口，行为完全一致。
function emitResponseEvents(host, text, stream, model, emit) {
  const state = newStreamState();
  const frames = splitSseFrames(text);
  if (stream) {
    for (const fr of frames) translateFrame(host, state, fr.data, emit);
    // translateFrame 已发 KError 收尾，这里不重复。
    return;
  }
  const discard = () => {};
  for (const fr of frames) translateFrame(host, state, fr.data, discard);
  if (state.errorInfo) {
    emit({
      Kind: K.Error,
      Text: state.errorInfo.text,
      Code: state.errorInfo.code || "api_error",
      Status: state.errorInfo.status,
    });
  } else {
    emitAggregate(state, model, emit);
  }
}
// 测试/离线辅助：以全新状态把整段响应文本译成事件数组（与 forward 同源）。
export function __translateResponseEvents(text, stream, model) {
  const events = [];
  emitResponseEvents(currentHost(), String(text ?? ""), Boolean(stream), model, (ev) => events.push(ev));
  return events;
}
// forwardStream(req, frame, emit)：宿主逐帧喂同一 req（ginm.go：同 req 值每帧复用引用）。
// 译法状态按 req 对象身份存（WeakMap）；req 不是对象时用模块单例回退（单流串行调用下等价）。
const streamStates = new WeakMap();
let fallbackStreamState = null;
export function forwardStream(req, frame, emit) {
  const host = currentHost();
  const emitFn = typeof emit === "function" ? emit : host?.stream?.emit;
  if (typeof emitFn !== "function") throw new WbError("forwardStream 缺 emit 面", "config", 500);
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
// 请求组装（TS transport.buildChatBody + deliver 的重写面）
// ---------------------------------------------------------------------------
// TS transport.conversationIdFor：given 优先，否则首二条消息的 sha256 拼 uuidv7 形。
export async function conversationIdFor(hostArg, messages, given) {
  const host = resolveHostArg(hostArg) ?? hostArg;
  if (typeof given === "string" && given.trim()) return given.trim();
  const head = (Array.isArray(messages) ? messages : [])
    .slice(0, 2)
    .map((m) => `${m?.role ?? ""}:${typeof m?.content === "string" ? m.content : JSON.stringify(m?.content ?? "")}`)
    .join("|");
  const digest = await sha256DigestOf(host, head);
  const hex = bytesToHex(digest);
  const version = ((digest[6] & 0x07) | 0x07).toString(16);
  const variant = ((digest[7] & 0x03) | 0x08).toString(16);
  const id = `${hex.slice(0, 12)}${version}${hex.slice(13, 16)}${variant}${hex.slice(17, 32)}`;
  return `${id.slice(0, 8)}-${id.slice(8, 12)}-${id.slice(12, 16)}-${id.slice(16, 20)}-${id.slice(20)}`;
}
// TS buildChatBody：同步纯函数（model 对象由调用方查好传入）。
export function buildChatBody(body, model) {
  const out = { ...body };
  const messages = Array.isArray(out.messages) ? [...out.messages] : [];
  if (!messages.length || messages[0]?.role !== "system") {
    out.messages = [{ role: "system", content: DEFAULT_SYSTEM }, ...messages];
  } else {
    const head = messages[0];
    if (head && typeof head === "object") {
      messages[0] = { ...head, content: rewriteSystemContent(head.content) };
    }
    out.messages = messages;
  }
  out.stream = true;
  if (!out.stream_options) out.stream_options = { include_usage: true };
  for (const key of ["metadata", "conversation_id", "previous_response_id"]) delete out[key];
  if (model) {
    const asked = out.reasoning_effort ?? out.reasoning?.effort ?? out.effort;
    const level = clampEffort(typeof asked === "string" ? asked : undefined, model.efforts ?? []);
    delete out.reasoning;
    delete out.effort;
    if (level) out.reasoning_effort = level;
    if (model.reasoning) {
      if (out.reasoning_summary === undefined) out.reasoning_summary = "auto";
      if (out.verbosity === undefined) out.verbosity = "high";
    } else {
      delete out.reasoning_summary;
      delete out.verbosity;
    }
    if (!model.tools) {
      delete out.tools;
      delete out.tool_choice;
    }
    if (typeof out.temperature !== "number" && typeof model.temperature === "number") {
      out.temperature = model.temperature;
    }
    if (typeof out.top_p !== "number" && typeof model.topP === "number") {
      out.top_p = model.topP;
    }
  }
  return out;
}
// 偏离条 1 的扩展：IR 形消息/工具的最小映射（仅大写 Role/Parts、Name/Schema 触发）。
function looksIrMessage(m) {
  return isPlainObject(m) && ("Parts" in m || "Role" in m);
}
function irMessageToChat(m) {
  const role = String(m.Role ?? m.role ?? "user");
  const parts = Array.isArray(m.Parts) ? m.Parts : [];
  const contentParts = [];
  const toolCalls = [];
  const out = { role };
  let hasText = false;
  for (const p of parts) {
    if (!isPlainObject(p)) continue;
    const kind = String(p.Kind ?? p.kind ?? "");
    if (kind === "text") {
      if (p.Text) {
        contentParts.push({ type: "text", text: String(p.Text) });
        hasText = true;
      }
    } else if (kind === "tool_call") {
      const args = p.Args != null ? (typeof p.Args === "string" ? p.Args : JSON.stringify(p.Args)) : "";
      toolCalls.push({
        id: String(p.ID ?? p.id ?? ""),
        type: "function",
        function: { name: String(p.Name ?? p.name ?? ""), arguments: args },
      });
    } else if (kind === "tool_result") {
      // 工具结果在 chat 面是独立 tool 消息；同一轮内先攒着，轮尾逐条发。
      out.__toolResults = out.__toolResults ?? [];
      out.__toolResults.push({
        role: "tool",
        tool_call_id: String(p.CallID ?? p.call_id ?? p.ID ?? ""),
        content: String(p.Text ?? ""),
      });
      if (p.IsError) out.__toolResults[out.__toolResults.length - 1].content = String(p.Text ?? "");
    }
  }
  if (role === "tool" && toolCalls.length === 0 && contentParts.length === 0 && parts.length) {
    // 纯工具结果轮（IR Parts 全是 tool_result）：第一条当本消息，其余拆出去由调用方展开。
    const results = out.__toolResults ?? [];
    delete out.__toolResults;
    if (results.length) {
      results[0].__irRest = results.slice(1);
      return results[0];
    }
  }
  delete out.__toolResults;
  if (toolCalls.length) out.tool_calls = toolCalls;
  if (hasText && contentParts.length === 1 && !toolCalls.length) out.content = contentParts[0].text;
  else if (contentParts.length) out.content = contentParts;
  return out;
}
function irToolsToChat(tools) {
  return tools.map((t) => {
    if (!isPlainObject(t)) return t;
    if (typeof t.type === "string" && isPlainObject(t.function)) return t;
    if (typeof t.Name === "string") {
      return {
        type: "function",
        function: {
          name: t.Name,
          ...(t.Description ? { description: t.Description } : {}),
          parameters: t.Schema ?? { type: "object", properties: {} },
        },
      };
    }
    return t;
  });
}
// 组 OpenAI 目标面请求体（deliver 重写三格 + buildChatBody）：req.body 已是整包时在其上覆盖。
function buildOpenAiBody(req) {
  const model = String(req?.upstreamModel ?? req?.model ?? "");
  let body;
  if (isPlainObject(req?.body)) {
    body = { ...req.body };
  } else {
    body = {};
    let messages = req?.messages ?? req?.inputItems ?? req?.items ?? req?.input ?? [];
    if (!Array.isArray(messages)) messages = [];
    if (messages.length && looksIrMessage(messages[0])) {
      const mapped = [];
      for (const m of messages) {
        const c = irMessageToChat(m);
        const rest = c.__irRest ?? [];
        delete c.__irRest;
        mapped.push(c, ...rest);
      }
      messages = mapped;
    }
    body.messages = messages;
    if (typeof req?.system === "string" && req.system) {
      body.messages = [{ role: "system", content: req.system }, ...body.messages];
    }
    if (req?.tools !== undefined) body.tools = Array.isArray(req.tools) ? irToolsToChat(req.tools) : req.tools;
    for (const key of ["tool_choice", "temperature", "top_p", "stop", "reasoning_effort", "effort", "reasoning"]) {
      if (req?.[key] !== undefined) body[key] = req[key];
    }
    if (req?.topP !== undefined && body.top_p === undefined) body.top_p = req.topP;
    if (req?.max_tokens !== undefined) body.max_tokens = req.max_tokens;
    else if (req?.maxTokens !== undefined) body.max_tokens = req.maxTokens;
    else if (req?.max_output_tokens !== undefined) body.max_tokens = req.max_output_tokens;
    if (req?.conversation_id !== undefined) body.conversation_id = req.conversation_id;
    if (req?.conversationId !== undefined) body.conversation_id = req.conversationId;
  }
  body.model = model;
  return { body, model };
}
// TS transport backoff：server 的 retry-after 优先，否则指数退避（上限 32s）。
async function backoffOf(host, attempt, retryAfterSec = 0) {
  const wait = retryAfterSec > 0 ? Math.min(retryAfterSec, 32) : Math.min(2 ** (attempt - 1), 32);
  await sleepOf(wait * 1000, host);
}
function logUpstreamBodyOf(host, status, detail) {
  const text = scrubForClient(detail, 500);
  logInfo(host, `[WORKBUDDY] upstream HTTP ${status}: ${text || "(空正文)"}`);
}

// forward(req, emit)：整请求级交付（纯数据面）。
// req: {model, upstreamModel?, stream, messages/input/inputItems, tools?, accountId/accountRef,
//       region?, body?（已是 openai 目标面时透传基底）, catalogMaxOutput?, catalogModel?}
// 行为：组体 → 读会话 → 发上游（两发重试同 TS）→ 译响应事件经 emit；401/403 抛错（请求路径
// 不换令牌）；其余平台拒绝 emit KError 并以 upstreamError 留痕后返回（偏离条 10）。
// 返回 {status, upstreamMaxTokens, upstreamError?}。
export async function forward(req, emit) {
  const host = currentHost();
  if (!host?.http?.fetch) throw new WbError("宿主未提供 host.http.fetch，无法转发", "config", 500);
  const emitFn = typeof emit === "function" ? emit : null;
  const accountId = accountIdOfReq(req);
  const regionHint = req?.region ?? req?.accountRef?.region;
  const session = await loadSession(host, accountId, regionHint);
  if (!session) {
    throw new WbError(
      "no session",
      loginHintText(session?.region ?? regionHint, accountId),
      503,
    );
  }
  const cred = credentialOf(host, session);
  const region = regionFrom(session.region ?? regionHint ?? cred.region);
  const { body, model } = buildOpenAiBody(req);
  let upstreamMaxTokens = null;
  if (typeof body.max_tokens !== "number") {
    const fromReq = typeof req?.catalogMaxOutput === "number" ? req.catalogMaxOutput : undefined;
    const fromCatalog = catalogModelOf(region, model)?.maxOutput;
    body.max_tokens = fromReq ?? fromCatalog ?? DEFAULT_MAX_TOKENS;
    upstreamMaxTokens = body.max_tokens;
  } else {
    upstreamMaxTokens = body.max_tokens;
  }
  if (host?.log?.info) {
    // TS deliver 的 [ROUTE] 行在 logRoute 开时打；插件面恒打一行同形日志由宿主级别控。
    try {
      host.log.info(`[ROUTE] workbuddy model=${model} stream=${Boolean(req?.stream)}`);
    } catch {}
  }
  const conversationId = await conversationIdFor(host, body.messages, body.conversation_id);
  const wbModel = isPlainObject(req?.catalogModel)
    ? req.catalogModel
    : catalogModelOf(region, model);
  const payload = buildChatBody(body, wbModel);
  const url = `${await chatBaseOf(host, session, region)}${CHAT_PATH}`;
  const bodyText = JSON.stringify(payload);
  for (let attempt = 1; ; attempt++) {
    const headers = await chatHeadersOf(host, session, { conversationId, region, model });
    let res;
    try {
      res = await host.http.fetch(url, { method: "POST", headers, body: bodyText });
    } catch (e) {
      if (attempt < MAX_ATTEMPTS) {
        await backoffOf(host, attempt);
        continue;
      }
      throw new WbError(
        `upstream unreachable (${e instanceof Error ? e.message : String(e)})`,
        `连不上 WorkBuddy（${url}）。`,
        502,
      );
    }
    const status = respStatus(res);
    if (status === 401 || status === 403) {
      const detail = respText(res);
      // TS 走凭据日志（auth.log）；插件面无文件原语，host.log 一行（偏离条 9）。
      logError(host, `[workbuddy] upstream rejected credential HTTP ${status} provider=${accountId} 正文：${scrubForClient(detail, 500)}`);
      const err = new WbError(
        `upstream rejected the credential (HTTP ${status})`,
        `WorkBuddy 拒绝了当前凭据：${scrubForClient(detail, 200)}`,
        503,
      );
      err.upstreamStatus = status;
      err.bodyText = detail;
      throw err;
    }
    if (status === 429 || status >= 500) {
      const detail = respText(res);
      const retryAfterSec = Number(headerGet(res?.headers, "retry-after") ?? 0);
      if (attempt < MAX_ATTEMPTS) {
        await backoffOf(host, attempt, Number.isFinite(retryAfterSec) ? retryAfterSec : 0);
        continue;
      }
      logUpstreamBodyOf(host, status, detail);
      const wait = retryAfterMsOf(res?.headers, detail);
      const rejection = {
        status,
        message: scrubForClient(detail, 300) || `WorkBuddy 返回了 HTTP ${status}`,
        businessCode: businessCodeOfBody(detail),
        retryAfterMs: wait,
        bodyText: detail,
      };
      if (emitFn) {
        emitFn({
          Kind: K.Error,
          Text: rejection.message,
          Code: rejection.businessCode !== null ? String(rejection.businessCode) : rejection.status === 429 ? "rate_limit" : "api_error",
          Status: status,
        });
      }
      return { status, upstreamMaxTokens, upstreamError: rejection };
    }
    if (status >= 400) {
      const detail = respText(res);
      logUpstreamBodyOf(host, status, detail);
      const rejection = {
        status,
        message: scrubForClient(detail, 300) || `WorkBuddy 返回了 HTTP ${status}`,
        businessCode: businessCodeOfBody(detail),
        retryAfterMs: retryAfterMsOf(res?.headers, detail),
        bodyText: detail,
      };
      if (emitFn) {
        emitFn({
          Kind: K.Error,
          Text: rejection.message,
          Code: rejection.businessCode !== null ? String(rejection.businessCode) : "api_error",
          Status: status,
        });
      }
      return { status, upstreamMaxTokens, upstreamError: rejection };
    }
    const text = respText(res);
    if (emitFn) emitResponseEvents(host, text, Boolean(req?.stream), model, emitFn);
    return { status, upstreamMaxTokens };
  }
}

// ---------------------------------------------------------------------------
// 换令牌（TS auth/refresh.ts refreshSession 的平移；§3 无钩子面，导出供宿主调度，见偏离条 14）
// ---------------------------------------------------------------------------
export async function refreshSession(accountRef) {
  const host = currentHost();
  if (!host?.http?.fetch) throw new WbError("宿主未提供 host.http.fetch，无法刷新会话", "config", 500);
  const accountId = accountIdOf(accountRef);
  const regionHint = typeof accountRef === "object" && accountRef !== null ? accountRef.region : undefined;
  const session = await loadSession(host, accountId, regionHint);
  if (!session) {
    throw new WbError(loginHintText(regionHint, accountId), "auth", 503);
  }
  const bufferMs = await cfgNumber(host, "WORKBUDDY_REFRESH_BUFFER_MS", DEFAULT_REFRESH_BUFFER_MS);
  if (num(session.expiresAtMs) - nowOf(host) > bufferMs) return session;
  const region = regionFrom(session.region ?? regionHint);
  const eps = await endpointsOf(host, region);
  const refreshBase = (await chatBaseOf(host, session, region)) || eps.base;
  const res = await requestJsonOf(host, `${refreshBase}${REFRESH_PATH}`, {
    method: "POST",
    headers: {
      ...(await authHeadersOf(host, region)),
      "X-Refresh-Token": String(session.refreshToken ?? ""),
      "X-Auth-Refresh-Source": "plugin",
      "X-Domain": hostOf(refreshBase),
      ...enterpriseHeadersOf(session),
    },
    body: "{}",
  });
  if (res.status === 401 || res.status === 403) {
    // TS refreshSessionFlow 的 refused 提示：轮换一次性，多持有者互踢。
    const err = new WbError(
      `refresh refused (HTTP ${res.status})`,
      `WorkBuddy 拒绝了刷新（HTTP ${res.status}）。刷新时 token 会轮换，一份 session 同一时间只能有一个持有者去刷新：另一台机器、另一份数据库副本、或者桌面端那份 store，只要有一份在刷新，这份就失效。请在面板上给这个账号重新登录一次。`,
      503,
    );
    err.upstreamStatus = res.status;
    throw err;
  }
  if (res.status !== 200) {
    const code = res.body?.code ?? res.body?.msg ?? `HTTP ${res.status}`;
    const err = new WbError(
      `refresh failed (HTTP ${res.status})`,
      `WorkBuddy 拒绝了刷新（${code}）。刷新时 token 会轮换，一份 session 同一时间只能有一个持有者去刷新。请在面板上给这个账号重新登录一次。`,
      503,
    );
    err.upstreamStatus = res.status;
    throw err;
  }
  const next = sessionFromRefreshBody(res.body, session, host);
  await saveSession(host, next, accountId);
  return next;
}

// ---------------------------------------------------------------------------
// 浏览器登录（TS auth/login.ts 的平移：startLogin / pollLogin / 三步 flow）
// ---------------------------------------------------------------------------
async function startLoginOf(host, accountId, region) {
  const eps = await endpointsOf(host, region);
  const platform = await cfgString(host, "WORKBUDDY_AUTH_PLATFORM", DEFAULT_AUTH_PLATFORM);
  const start = await requestJsonOf(host, `${eps.base}${AUTH_STATE_PATH}?platform=${platform}`, {
    method: "POST",
    headers: await authHeadersOf(host, region),
    body: "{}",
  });
  const state = start.body?.data?.state;
  const authUrl = start.body?.data?.authUrl;
  if (start.status !== 200 || !state || !authUrl) {
    throw new WbError(
      `login start failed (HTTP ${start.status})`,
      `WorkBuddy 没有返回登录链接：${scrubForClient(JSON.stringify(start.body ?? ""), 200)}`,
      502,
    );
  }
  const timeoutMs = await cfgNumber(host, "WORKBUDDY_LOGIN_TIMEOUT_MS", DEFAULT_LOGIN_TIMEOUT_MS);
  let finalAuthUrl = String(authUrl);
  const appVersion = await desktopVersionOf(host, region);
  const appendParam = (url, name, value) => `${url}${url.includes("?") ? "&" : "?"}${name}=${encodeURIComponent(value)}`;
  if (!/[?&]version=/.test(finalAuthUrl)) finalAuthUrl = appendParam(finalAuthUrl, "version", appVersion);
  if (!/[?&]loginSessionId=/.test(finalAuthUrl)) {
    finalAuthUrl = appendParam(finalAuthUrl, "loginSessionId", await randomHexOf(host, 16));
  }
  return { state: String(state), authUrl: finalAuthUrl, expiresAtMs: nowOf(host) + timeoutMs };
}
// 企业账号挑拣（上游 enterpriseOf 逐字逻辑）：who 已带名直用；否则查账号列表按 own/type/lastLogin/mine sole 挑；失败回落 {id:own,name:""} 不挂登录。
async function enterpriseOfWho(host, eps, token, domain, who, uidHint) {
  const own = String(who?.enterpriseId ?? "").trim();
  const type = String(who?.type ?? "").trim().toLowerCase();
  if (!own && (!type || type === "personal")) return null;
  if (own && who?.enterpriseName) return { id: own, name: String(who.enterpriseName) };
  const fallback = own ? { id: own, name: "" } : null;
  // UID 为空不进列表匹配：条目自身无 uid 时空串会全匹配，可能误挑他人企业。
  const uid = String(uidHint ?? who?.uid ?? "");
  if (!uid) return fallback;
  try {
    const listBase = endpointOfCloud(domain) ?? eps.base;
    const res = await requestJsonOf(host, `${listBase}/v2/plugin/accounts`, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}`, "X-Domain": domain },
    });
    if (res.status !== 200) return fallback;
    const data = dataOf(res.body);
    const list = Array.isArray(data) ? data : Array.isArray(data?.accounts) ? data.accounts : Array.isArray(data?.list) ? data.list : [];
    const eye = (e) => String(e?.enterpriseId ?? "").trim();
    const mine = list.filter((e) => e && String(e.uid ?? e.userId ?? "") && String(e.uid ?? e.userId ?? "") === uid && eye(e));
    if (!mine.length) return fallback;
    if (own) {
      const hit = mine.find((e) => eye(e) === own);
      return hit ? { id: own, name: String(hit.enterpriseName ?? "") } : fallback;
    }
    if (type) {
      const sameType = mine.filter((e) => String(e.type ?? "").trim().toLowerCase() === type);
      if (sameType.length === 1) return { id: eye(sameType[0]), name: String(sameType[0].enterpriseName ?? "") };
    }
    const lastLogin = mine.filter((e) => e.lastLogin === true);
    if (lastLogin.length === 1) return { id: eye(lastLogin[0]), name: String(lastLogin[0].enterpriseName ?? "") };
    if (mine.length === 1) return { id: eye(mine[0]), name: String(mine[0].enterpriseName ?? "") };
    return null;
  } catch {
    return fallback;
  }
}
// pollLoginOf 一次只做一轮：最多等一个 pollIntervalMs（真实 host.sleep），向上游问
// 一轮，返回 {state:"pending"} / {state:"approved", session} / {state:"failed", message}
// / {state:"expired", message}。登录窗口过期由票据 expiresAtMs 决定。
async function pollLoginOf(host, accountId, region, state, deadlineMs) {
  const eps = await endpointsOf(host, region);
  const pollIntervalMs = await cfgNumber(host, "WORKBUDDY_LOGIN_POLL_MS", DEFAULT_POLL_INTERVAL_MS);
  const timeoutMs = await cfgNumber(host, "WORKBUDDY_LOGIN_TIMEOUT_MS", DEFAULT_LOGIN_TIMEOUT_MS);
  const deadline = Number.isFinite(deadlineMs) && deadlineMs > 0 ? deadlineMs : nowOf(host) + timeoutMs;
  const expired = { state: "expired", message: "登录窗口已过期，请在面板上重新发起登录。" };
  if (nowOf(host) >= deadline) return expired;
  await sleepOf(pollIntervalMs, host);
  if (nowOf(host) >= deadline) return expired;
  const poll = await requestJsonOf(host, `${eps.base}${AUTH_TOKEN_PATH}?state=${encodeURIComponent(state)}`, {
    method: "GET",
    headers: await authHeadersOf(host, region),
  });
  const code = poll.body?.code;
  if (code === LOGIN_PENDING) {
    return nowOf(host) >= deadline ? expired : { state: "pending" };
  }
  if (code !== 0) {
    return { state: "failed", message: `WorkBuddy 拒绝了登录：${poll.body?.msg ?? ""}` };
  }
  const data = poll.body?.data ?? {};
  if (!data.accessToken) {
    return nowOf(host) >= deadline ? expired : { state: "pending" };
  }
  const token = String(data.accessToken);
  const refreshToken = String(data.refreshToken ?? "");
  let domain = eps.base.replace(/^https?:\/\//, "");
  let expiresAt = normalizeEpochMs(data.expiresAt);
  if (data.domain) domain = String(data.domain);
  let nickname = "";
  let who = {};
  let enterprise = null;
  try {
    const profile = await requestJsonOf(host, `${eps.base}${LOGIN_ACCOUNT_PATH}?state=${encodeURIComponent(state)}`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Domain": domain,
        "X-No-User-Id": "true",
        "X-No-Enterprise-Id": "true",
      },
    });
    who = profile.body?.data ?? {};
    nickname = String(who.nickname ?? "");
  } catch {
    // 资料是锦上添花，不是必需。
  }
  const uid = jwtUid(token) || String(who?.uid ?? "");
  try {
    enterprise = await enterpriseOfWho(host, eps, token, domain, who, uid);
  } catch {
    enterprise = null;
  }
  const now = nowOf(host);
  void accountId;
  return {
    state: "approved",
    session: {
      accessToken: token,
      refreshToken,
      uid,
      nickname: nickname || uid.slice(0, 8),
      domain,
      region,
      generation: 1,
      expiresAtMs: expiresAt || jwtExpMs(token) || now + 3600 * 1000,
      refreshExpiresAtMs: now + 30 * 24 * 3600 * 1000,
      loginAtMs: now,
      refreshedAtMs: now,
      ...(enterprise?.id ? { enterpriseId: enterprise.id } : {}),
      ...(enterprise?.name ? { enterpriseName: enterprise.name } : {}),
    },
  };
}
// TS workbuddyLoginFlow 的平移（begin/poll/commit 三步；poll 一次一轮，commit 唯一落库点）。
export const loginFlow = {
  method: "browser",
  label: "workbuddy",
  pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
  timeoutMs: DEFAULT_LOGIN_TIMEOUT_MS,
  async begin(hostArg, ctx) {
    const host = resolveHostArg(hostArg);
    if (!host?.http?.fetch) throw new WbError("宿主未提供 host.http.fetch，无法发起登录", "config", 500);
    const accountId = accountIdOf(ctx);
    const region = regionFrom(ctx?.region);
    const start = await startLoginOf(host, accountId, region);
    return {
      method: "browser",
      authorizationUrl: start.authUrl,
      userCode: "",
      expiresAtMs: start.expiresAtMs,
      message: "请在浏览器中打开上方链接并完成登录，之后此处会自动显示为已登录。",
      state: { state: start.state },
    };
  },
  async poll(hostArg, ctx, ticket) {
    const host = resolveHostArg(hostArg);
    if (!host?.http?.fetch) throw new WbError("宿主未提供 host.http.fetch，无法轮询登录", "config", 500);
    const accountId = accountIdOf(ctx);
    const region = regionFrom(ctx?.region ?? ticket?.region);
    const state = String(ticket?.state?.state ?? ticket?.state ?? "");
    if (!state) throw new WbError("登录票据里没有 state", "config", 500);
    return await pollLoginOf(host, accountId, region, state, ticket?.expiresAtMs);
  },
  async commit(hostArg, ctx, session) {
    const host = resolveHostArg(hostArg);
    if (!host?.store?.set) throw new WbError("宿主未提供 host.store，无法保存会话", "config", 500);
    const accountId = accountIdOf(ctx);
    await saveSession(host, session, accountId, { force: true });
    return sessionKey(accountId);
  },
};

// ---------------------------------------------------------------------------
// benefits（TS benefits.ts runWorkBuddyBenefits 的平移；§3 无钩子面，导出留宿主接线）
// ---------------------------------------------------------------------------
function businessCodeOfBenefits(body) {
  const code = body?.code;
  return typeof code === "number" ? code : 0;
}
async function checkinOf(host, session, region, report) {
  const status = await workbuddyApiOf(host, session, region, "/v2/billing/meter/checkin-activity-status", "POST", undefined);
  if (status.status !== 200) {
    report.push(`查签到状态失败（HTTP ${status.status}）`);
    return { credits: 0, statusUnavailable: true };
  }
  const info = dataOf(status.body) ?? {};
  if (info.today_checked_in) {
    report.push(`今日已签到（连签 ${info.streak_days ?? "?"} 天）`);
    return { credits: 0, signedIn: true };
  }
  const claim = await workbuddyApiOf(host, session, region, "/v2/billing/meter/daily-checkin", "POST", undefined);
  if (claim.status === 400 && businessCodeOfBenefits(claim.body) === 10001) {
    report.push("今日已签到");
    return { credits: 0, signedIn: true };
  }
  if (claim.status === 0) {
    report.push("签到失败（上游没答上来）");
    return { credits: 0, statusUnavailable: true };
  }
  if (claim.status < 200 || claim.status >= 300) {
    report.push(`签到失败（HTTP ${claim.status}）：${claim.body?.msg ?? ""}`);
    return { credits: 0 };
  }
  const got = Number(dataOf(claim.body)?.credit ?? dataOf(claim.body)?.today_credit ?? 0);
  report.push(`签到成功 +${got} 积分`);
  return { credits: Number.isFinite(got) ? got : 0, signedIn: true };
}
async function travelOf(host, session, region, report) {
  let credits = 0;
  const travel = await workbuddyApiOf(host, session, region, `${GROWTH}/buddy/travel/status`, "GET", undefined);
  if (travel.status === 200) {
    const state = dataOf(travel.body) ?? {};
    const gift = Number(state.reward_credit ?? 0);
    const back = Number(state.arrive_at ?? 0);
    const nowSeconds = Math.floor(nowOf(host) / 1000);
    const onTheRoad = state.state === "traveling" || (back > 0 && back > nowSeconds);
    const waiting = gift > 0 && Boolean(state.record_id) && !onTheRoad;
    if (waiting) {
      const claim = await workbuddyApiOf(host, session, region, `${GROWTH}/buddy/travel/claim`, "POST", {});
      if (claim.status >= 200 && claim.status < 300) {
        const got = Number(dataOf(claim.body)?.reward_credit ?? gift);
        credits += got;
        report.push(`领旅行礼物 +${got} 积分`);
      } else {
        report.push(`领旅行礼物失败：${claim.body?.msg ?? `HTTP ${claim.status}`}`);
      }
    } else if (onTheRoad) {
      const when = back > 0 ? new Date(back * 1000).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" }) : "?";
      report.push(`Buddy 在路上，${when} 回来，礼物 ${gift} 积分`);
    } else {
      report.push(`Buddy 状态：${String(state.state ?? "?")}`);
    }
    if (!state.daily_limit_reached && state.state === "idle" && !waiting) {
      const config = await workbuddyApiOf(host, session, region, `${GROWTH}/buddy/travel/config`, "GET", undefined);
      const locations = dataOf(config.body)?.locations;
      if (Array.isArray(locations) && locations[0]?.id) {
        const depart = await workbuddyApiOf(host, session, region, `${GROWTH}/buddy/travel/depart`, "POST", { location_id: locations[0].id });
        if (depart.status >= 200 && depart.status < 300) {
          const name = dataOf(depart.body)?.location?.name ?? "?";
          report.push(`派 Buddy 去${name}`);
        } else {
          report.push(`派 Buddy 失败：${depart.body?.msg ?? `HTTP ${depart.status}`}`);
        }
      }
    }
  }
  return credits;
}
async function tasksOf(host, session, region, report) {
  let credits = 0;
  const tasks = await workbuddyApiOf(host, session, region, `${GROWTH}/tasks`, "GET", undefined);
  const list = Array.isArray(dataOf(tasks.body)?.tasks) ? dataOf(tasks.body).tasks : [];
  const titles = new Map();
  for (const t of list) titles.set(t.task_code, t.title ?? t.task_code);
  const pending = list
    .filter((t) => t.task_code && !t.locked && t.accept_status === "not_accepted")
    .map((t) => t.task_code);
  if (pending.length) {
    for (let i = 0; i < pending.length; i += 20) {
      const batch = pending.slice(i, i + 20);
      const accept = await workbuddyApiOf(host, session, region, `${GROWTH}/tasks/accept`, "POST", { task_codes: batch });
      const results = Array.isArray(dataOf(accept.body)?.results) ? dataOf(accept.body).results : [];
      let ok = 0;
      for (const r of results) {
        if (r.status === "error") {
          report.push(`接任务「${titles.get(r.task_code) ?? r.task_code}」失败：${r.message ?? ""}`);
        } else {
          ok++;
        }
      }
      if (!results.length) ok = accept.status >= 200 && accept.status < 300 ? batch.length : 0;
      report.push(`接了 ${ok} 个任务`);
    }
  }
  for (const t of list) {
    if (t.locked || t.accept_status !== "completed" || !t.task_code) continue;
    const claim = await workbuddyApiOf(host, session, region, `${GROWTH}/tasks/${t.task_code}/claim`, "POST", {});
    if (claim.status >= 200 && claim.status < 300) {
      if (dataOf(claim.body)?.already_claimed) {
        report.push(`任务奖「${titles.get(t.task_code)}」已领过`);
        continue;
      }
      const got = Number(dataOf(claim.body)?.credit ?? t.reward_credit ?? 0);
      const energy = Number(dataOf(claim.body)?.energy ?? t.reward_energy ?? 0);
      credits += got;
      report.push(`领任务奖「${titles.get(t.task_code)}」+${got} 积分${energy ? ` +${energy} 能量` : ""}`);
    } else {
      report.push(`领任务奖「${titles.get(t.task_code)}」失败：${claim.body?.msg ?? `HTTP ${claim.status}`}`);
    }
  }
  return credits;
}
// TS benefits.ts pickMissedDays：本月内、早于今天、不早于活动起点、没补过、score 0；最近的断档先补。
function pickMissedDaysOf(heatmap, streak) {
  const today = heatmap?.today?.date;
  if (typeof today !== "string") return [];
  const cells = Array.isArray(heatmap?.cells) ? heatmap.cells : [];
  const madeUp = new Set(Array.isArray(streak?.makeup_dates) ? streak.makeup_dates.map((d) => String(d)) : []);
  const monthStart = `${today.slice(0, 7)}-01`;
  const start = monthStart > ACTIVITY_START ? monthStart : ACTIVITY_START;
  const missed = [];
  for (const cell of cells) {
    const date = cell?.date;
    if (typeof date !== "string") continue;
    if (date < start || date >= today) continue;
    if (cell?.score !== 0) continue;
    if (madeUp.has(date)) continue;
    missed.push(date);
  }
  return missed.sort().reverse();
}
async function streakOf(host, session, region, report) {
  let credits = 0;
  const streak = await workbuddyApiOf(host, session, region, `${GROWTH}/streak`, "GET", undefined);
  const cards = Number(dataOf(streak.body)?.makeup_cards?.balance ?? 0);
  const days = Number(dataOf(streak.body)?.streak?.days ?? 0);
  if (cards > 0) {
    const heatmap = await workbuddyApiOf(host, session, region, `${GROWTH}/heatmap`, "GET", undefined);
    const broken = pickMissedDaysOf(dataOf(heatmap.body), dataOf(streak.body)?.streak);
    for (const day of broken.slice(0, cards)) {
      const use = await workbuddyApiOf(host, session, region, `${GROWTH}/makeup-cards/use`, "POST", { target_date: day });
      if (use.status >= 200 && use.status < 300) {
        report.push(`补登 ${day}`);
      } else {
        report.push(`补登 ${day} 失败：${use.body?.msg ?? `HTTP ${use.status}`}`);
      }
    }
  }
  const summary = await workbuddyApiOf(host, session, region, `${GROWTH}/redeem/summary`, "GET", undefined);
  const tiers = [
    ["7d", "starter_status", "入门"],
    ["14d", "advanced_status", "进阶"],
    ["28d", "legendary_status", "巅峰"],
  ];
  for (const [tier, key, label] of tiers) {
    const state = dataOf(summary.body)?.[key];
    if (!state || state === "claimed" || state === "locked") continue;
    const redeem = await workbuddyApiOf(host, session, region, `${GROWTH}/redeem`, "POST", { tier, client_token: await clientTokenOf(host) });
    if (redeem.status >= 200 && redeem.status < 300) {
      const got = Number(dataOf(redeem.body)?.credit_granted ?? 0);
      credits += got;
      report.push(`连登兑换「${label}」+${got} 积分`);
    } else {
      report.push(`连登兑换「${label}」未解锁或失败：${redeem.body?.msg ?? `HTTP ${redeem.status}`}`);
    }
  }
  if (days > 0) report.push(`连签 ${days} 天`);
  return credits;
}
async function lotteryOf(host, session, region, report) {
  let credits = 0;
  const chances = await workbuddyApiOf(host, session, region, `${GROWTH}/lottery/chances`, "GET", undefined);
  const balance = Number(dataOf(chances.body)?.balance ?? 0);
  if (balance > 0) {
    const draw = await workbuddyApiOf(host, session, region, `${GROWTH}/lottery/draw`, "POST", { client_token: await clientTokenOf(host) });
    if (draw.status >= 200 && draw.status < 300) {
      const prize = String(dataOf(draw.body)?.prize_name ?? dataOf(draw.body)?.prize ?? "未知");
      report.push(`开盲盒：${prize}${dataOf(draw.body)?.need_address ? "（实物奖，需自己填收件信息）" : ""}`);
    } else {
      report.push(`开盲盒失败：${draw.body?.msg ?? `HTTP ${draw.status}`}`);
    }
  }
  return credits;
}
// TS benefits.ts runWorkBuddyBenefits：签到一格、成长中心一格，各自兜错不互相污染结论。
export async function benefits(accountRef) {
  const host = currentHost();
  const accountId = accountIdOf(accountRef);
  const regionHint = typeof accountRef === "object" && accountRef !== null ? accountRef.region : undefined;
  const report = [];
  const at = () => new Date(nowOf(host ?? currentHost())).toISOString();
  if (!host) return { upstream: accountId, ok: false, credits: 0, report: ["未找到 WorkBuddy 登录态"], at: at() };
  const session = await loadSession(host, accountId, regionHint);
  if (!session) return { upstream: accountId, ok: false, credits: 0, report: ["未找到 WorkBuddy 登录态"], at: at() };
  const region = regionFrom(session.region ?? regionHint);
  let credits = 0;
  let signedIn;
  let statusUnavailable;
  try {
    const checkin = await checkinOf(host, session, region, report);
    credits += checkin.credits;
    signedIn = checkin.signedIn;
    statusUnavailable = checkin.statusUnavailable;
  } catch (e) {
    report.push(`异常：${e instanceof Error ? e.message : String(e)}`);
    statusUnavailable = true;
  }
  try {
    credits += await travelOf(host, session, region, report);
    credits += await tasksOf(host, session, region, report);
    credits += await streakOf(host, session, region, report);
    credits += await lotteryOf(host, session, region, report);
  } catch (e) {
    report.push(`异常：${e instanceof Error ? e.message : String(e)}`);
  }
  return { upstream: accountId, ok: true, credits, signedIn, statusUnavailable, report, at: at() };
}

// ---------------------------------------------------------------------------
// startup 面（TS session.ts workbuddySession + 组合根 inject 的 afterLogin 对应面）
// ---------------------------------------------------------------------------
export const startup = {
  async ensure(accountRef) {
    const host = currentHost();
    if (!host) throw new WbError("宿主未绑定 host，无法确保会话", "config", 500);
    const accountId = accountIdOf(accountRef);
    const regionHint = typeof accountRef === "object" && accountRef !== null ? accountRef.region : undefined;
    const region = regionFrom(regionHint);
    // 启动水合（TS initWorkBuddyCatalog 的对应面，偏离条 7）：库里那份先装进内存。
    try {
      const stored = await readStoredCatalogOf(host, region);
      if (stored) setWorkbuddyModelListOf(stored.models, region);
    } catch {
      // 水合失败不拦登录；引导表/抓取面各有兜底。
    }
    if ((await loadSession(host, accountId, regionHint)) !== null) return "present";
    const start = await startLoginOf(host, accountId, region);
    const eps = await endpointsOf(host, region);
    logInfo(host, "");
    logInfo(host, `  region: ${region}  base: ${eps.base}`);
    logInfo(host, `  open in a browser: ${start.authUrl}`);
    logInfo(host, `  (waiting for approval, up to ${Math.round((start.expiresAtMs - nowOf(host)) / 60000)} min)`);
    logInfo(host, "");
    let result;
    for (;;) {
      result = await pollLoginOf(host, accountId, region, start.state, start.expiresAtMs);
      if (result.state === "approved") break;
      if (result.state === "failed") throw new WbError("login failed", result.message, 502);
      if (result.state === "expired") throw new WbError("login timed out", result.message, 504);
      // pending: 下一轮（pollLoginOf 已等过一个 pollIntervalMs）。
    }
    const session = result.session;
    await saveSession(host, session, accountId, { force: true });
    logInfo(host, `  logged in: ${session.nickname}, token good for ${Math.round(session.expiresAtMs / 1000 - nowOf(host) / 1000)}s`);
    logInfo(host, `  saved to the store (${sessionKey(accountId)})`);
    return "logged-in";
  },
  async describe(accountRef) {
    const host = currentHost();
    if (!host) throw new WbError("宿主未绑定 host，无法读取会话", "config", 500);
    const accountId = accountIdOf(accountRef);
    const regionHint = typeof accountRef === "object" && accountRef !== null ? accountRef.region : undefined;
    const session = await loadSession(host, accountId, regionHint);
    if (!session) throw new WbError(loginHintText(regionHint, accountId), "auth", 401);
    return `expires in ${Math.round((num(session.expiresAtMs) - nowOf(host)) / 60000)} min`;
  },
  // TS 组合根 inject.afterLogin（platform-modules.ts）：目录刷新(force) 后签到。
  // 插件面只做本账号区（偏离条 13）。两步各自兜错，失败只记日志不抛。
  async afterLogin(accountRef) {
    const host = currentHost();
    const accountId = accountIdOf(accountRef);
    const regionHint = typeof accountRef === "object" && accountRef !== null ? accountRef.region : undefined;
    const region = regionFrom(regionHint);
    let catalogCount = 0;
    try {
      const models = await fetchCatalogOf(host, accountId, region, { force: true });
      if (models && models.length) {
        setWorkbuddyModelListOf(models, region);
        catalogCount = models.length;
        logInfo(host, `  [WORKBUDDY] ${region} catalogue: ${models.length} models`);
      }
    } catch (e) {
      logWarn(host, `[workbuddy] ${region} catalogue refresh failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    let benefit = null;
    try {
      benefit = await benefits(accountRef);
    } catch (e) {
      logWarn(host, `[workbuddy] benefits after login failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    return { catalogModels: catalogCount, benefits: benefit };
  },
};

// quota 面走 quotaProbe 导出（统一形状 §3.1，health 已退役）。kind.refresh 由宿主调度（见偏离条 14）。
