// plugins/opencode-go/index.js — OpenCode Go 额度插件（JS 形态）。
//
// 设计定版：docs/references/designs/2026-12-15-opencode-go-quota-design.md（仓外
// /mnt/data/doc/agentfacade/2026-12-15-opencode-go-quota-design.md，本文档头注明
// 2026-12-15 已派实现单；本插件只落设计 3.1 / 3.2 / 3.6 的形状）。
//
// 只声明 QUOTA + LOGIN 两面（设计 3.1）：
//   - 不接 forward——推理面已由平台行 kind=responses 直通（opencode.ai/inference/go/
//     openai/v1 的 Responses 形态），不经插件。manifest 的 inferWith 仍按现行契约
//     必填面填 "api_key"（同 tokenrhythm 先例 plugins/tokenrhythm/index.js:20-37：
//     inferWith 声明的是「平台行用哪一份凭据推理」，与本插件 login 的 OAuth 会话
//     不是一回事）。
//   - quota.fields=[]（设计 3.1/3.3 定版）：凭据走 OAuth 会话格，不另设面板字段格
//     （七牛 account 格除外，本插件不设）。
//   - login = "device"（设计 3.6 实测形态）：OAuth Device Grant（RFC 8628 同形），
//     loginFlow begin/poll/commit 三步照 minimax 先例（plugins/minimax/index.js 的
//     minimaxLoginFlow：begin 回票据、poll 单次问一问、commit 唯一落库点）。
//
// 偏差与取舍（逐条）:
//   1. 窗口形状已统一为条目化 {label, kind(interval/weekly/monthly), remainingPercent, resetsAt}
//      （remainingPercent = 100 - usedPercent，resetsAt = resetsAtMs 毫秒）。go/status 的
//      access.meters 三档原样映射；无规则/无窗保持 unknown。
//   2. quotaProbe 内刷新：派单要求「access 过期且有 refreshToken 时先刷新一次再探测」。
//      minimax 先例的纪律是请求路径永不换令牌、定时器承担刷新（plugins/minimax/index.js
//      偏离条12）——但那是推理请求路径；本插件没有 forward，quotaProbe 是低频探测面，
//      在探测里刷新一次与推理路径的换令牌放大不是一回事，故照派单落。刷新形态照
//      minimax parseGrant/sessionFromGrant（grant_type=refresh_token 同端点、token
//      响应字段同形），刷新失败 → unauthorized 并提示重新登录。
//   3. Console API/zen 两路不做（设计定版）：不回退 Console key/export 推理 key 直调，
//      无会话即 missing、不可达即 unknown（设计 3.1 兜底条「不回退、直接 unknown」/
//      3.5 取舍条）。§2 的 usage/export 与 budget-policies 两端点在本插件内不出现。
//   4. orgId 缺失 → unknown（设计 3.6：「org_id 缺失时探测不可达（回 unknown 写明）」）。
//      go/status 的 x-org-id 头取会话格的 orgId；会话里没有 orgId 就不发请求。
//
// IO 只经宿主原语：fetch（返回标准 Response）/ host.store / host.log / host.now / host.uuid。
// 本模块不碰 process/require 全局，不直接读 env。
//
// 插件契约（§3 表）：manifest + quotaProbe + loginFlow。capabilities 由宿主按导出面
// 归一（go/internal/pluginrt capabilitiesOf：导出 quotaProbe → quota、loginFlow →
// login；不导出 forward/health/credential/models/benefits）。

export const manifest = {
  id: "opencode-go",
  api: "^1",
  version: "1.1.0",
  // 开放平台无自有 kind：不声明 platforms[]（宿主契约：platforms 条目必带
  // kind，纯 quota 面插件不注册平台行）。推理面不归本插件（设计 3.1：平台行
  // kind=responses 直通推理，凭据是平台行自己的 api_key 格，与 OAuth 会话互不
  // 相干）；inferWith/allowedHosts 由 quota 面承载。login 方法词由 loginFlow
  // 导出自带（method=device），不再经平台条目声明。
  quota: {
    // 设计 3.3：登记表里 quota 插件 id 是 opencode-go-console（quota.id），平台侧
    // plugin_ids 挂的是 manifest.id=opencode-go。两 id 别混。
    id: "opencode-go-console",
    // 设计 3.1/3.3：认平台行推理地址（kind=responses 的 opencode-go 行），不认
    // Console 面地址（与 tokenrhythm 同纪律：baseUrls 写推理地址）。
    baseUrls: ["https://opencode.ai/inference/go/openai/v1"],
    label: "OpenCode Go",
    // 设计 3.1 定版：fields=[]，凭据走 OAuth 会话格（session:provider:<账号>），
    // 不另设格子。
    fields: [],
    inferWith: "api_key",
    // 设计 3.1：allowedHosts 仍只 opencode.ai（OAuth 与 go/status 同域）。
    allowedHosts: ["opencode.ai"],
  },
  configFields: [
    { key: "OPENCODE_GO_DEVICE_CODE_URL", label: "Device Code 地址", type: "string" },
    { key: "OPENCODE_GO_DEVICE_TOKEN_URL", label: "Device Token 地址", type: "string" },
    { key: "OPENCODE_GO_STATUS_URL", label: "Status 地址", type: "string" },
  ],
};

// ---------------------------------------------------------------------------
// 上游字面量（设计 3.6 实测端点/字段；魔数就近注释出处）
// ---------------------------------------------------------------------------

// 设计 3.6：device code 端点 POST /console/auth/device/code。
const DEVICE_CODE_URL = "https://opencode.ai/console/auth/device/code";
// 设计 3.6：token 端点 POST /console/auth/device/token。
const DEVICE_TOKEN_URL = "https://opencode.ai/console/auth/device/token";
// 设计 3.6：刷新用同一 token 端点，grant_type=refresh_token。
// 设计 3.5/3.6：额度面 GET /console/api/go/status（x-org-id 头）。
const GO_STATUS_URL = "https://opencode.ai/console/api/go/status";

// host.config.get 覆盖键（测试/本地假上游用；默认值仍是上面的生产地址）。
const DEVICE_CODE_URL_KEY = "OPENCODE_GO_DEVICE_CODE_URL";
const DEVICE_TOKEN_URL_KEY = "OPENCODE_GO_DEVICE_TOKEN_URL";
const GO_STATUS_URL_KEY = "OPENCODE_GO_STATUS_URL";

// 设计 3.6：client_id 字面量（官方 opencode-cli 的 console client）。
const CLIENT_ID = "opencode-cli";
// 设计 3.6：UA 官方用 "opencode/cli" 版本无关形（console 接 VERSIONLESS UA），插件照发。
const USER_AGENT = "opencode/cli";

// 设计 3.2 窗口定版（OAuth 面自带三档，与首页显示同源同值）：
// go/status 的 access.meters.{fiveHour,week,month} → tokenPlan.windows 三格原样回，
// label 用 Console 档名「5 小时」/「本周」/「本月」（设计 3.2 末条 + 3.5 表格行）。
const METER_WINDOWS = [
  { meter: "fiveHour", label: "5 小时", kind: "interval" },
  { meter: "week", label: "本周", kind: "weekly" },
  { meter: "month", label: "本月", kind: "monthly" },
];

// 设计 3.6：UA 字面量同上；device pollIntervalMs 缺省兜底（服务端回 interval 时以
// 服务端为准——poll 只回票据里的 interval，框架按此再问，minimax 先例同形）。
const DEFAULT_POLL_INTERVAL_MS = 5000;
// device code 有效期缺省兜底（服务端回 expires_in 时以它为准）。
const DEFAULT_EXPIRES_IN_SEC = 300;

// TS oauth/session.ts 会话记录形状（minimax 先例，设计 3.6 同形面条）：
// {schemaVersion, clientId, scopes?, accessToken, refreshToken, tokenType,
//  expiresAtMs, generation, loginAtMs, refreshedAtMs, orgId?}。
// 本插件额外带 orgId（3.6：org_id 随 token 响应回来，go/status 的 x-org-id 头取它）。
const sessionKey = (accountId) => `session:provider:${accountId}`;

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function parseJson(text) {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

// ISO 或毫秒 → 毫秒（resetsAt 原样带回：设计 3.5 表格 resetsAt 是 ISO 字符串形，
// 本插件窗口格的 resetsAt 是毫秒数，契约测试以毫秒断言为准）。
function parseAtMs(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (!v && v !== 0) return 0;
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? t : 0;
}

// 标准 Response 面：状态读 res.status、正文经 text() 一次读出（body 只能消费一次）。
async function readBodyText(r) {
  return r ? await r.text() : "";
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

// TS upstream/status.ts retryAfterMs 的插件面简化（同 minimax 先例）：头优先
// （秒数或 HTTP 日期），正文宽松兜底（数字+单位，≤60s 上限）。完整分句边界口径归
// tokenrhythm 插件的完整平移；本插件只报限流恢复时刻的估算，宿主侧的口径收口另议。
function retryAfterMsOf(host, headers, bodyText) {
  const raw = headerGet(headers, "retry-after");
  if (raw) {
    const t = String(raw).trim();
    if (t) {
      const sec = Number(t);
      if (Number.isFinite(sec)) return Math.max(0, Math.round(sec * 1000));
      const at = Date.parse(t);
      if (Number.isFinite(at)) return Math.max(0, at - nowOf(host));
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


function describeThrow(error) {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError")
      return `等平台超时（${error.message}）`;
    if (error.name === "TypeError") return `连不上平台（${error.message}）`;
    return `${error.name}：${error.message}`;
  }
  return String(error);
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// 宿主绑定：host 是宿主安装的全局原语对象，钩子调用期直接读 globalThis.host。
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

function nowOf(host) {
  const v = host?.now?.();
  return Number.isFinite(v) ? v : Date.now();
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
const bareUrl = (v) => String(v).replace(/\/+$/, "");
async function deviceCodeUrlOf(host) {
  return bareUrl(await cfgString(host, DEVICE_CODE_URL_KEY, DEVICE_CODE_URL));
}
async function deviceTokenUrlOf(host) {
  return bareUrl(await cfgString(host, DEVICE_TOKEN_URL_KEY, DEVICE_TOKEN_URL));
}
async function goStatusUrlOf(host) {
  return bareUrl(await cfgString(host, GO_STATUS_URL_KEY, GO_STATUS_URL));
}

// ---------------------------------------------------------------------------
// 会话格（设计 3.6 同形面条：会话格形状照 minimax session:provider:<账号>）
// ---------------------------------------------------------------------------

// The wrapper chooses the namespace by key shape: session ids are
// credentials and belong in host.store.secrets, other state in account
function secretKindOf(key) {
  if (typeof key !== "string") return "";
  if (key.startsWith("session:provider:")) return "session";
  return "";
}

async function storeGet(host, key) {
  const kind = secretKindOf(key);
  if (kind ? !host?.store?.secrets?.get : !host?.store?.account?.get) return null;
  const v = kind ? await host.store.secrets.get(key) : await host.store.account.get(key);
  if (v == null) return null;
  if (typeof v === "string") return parseJson(v);
  return v;
}

async function storeSet(host, key, value) {
  const kind = secretKindOf(key);
  if (kind) await host.store.secrets.set(key, value, kind);
  else await host.store.account.set(key, value);
}

const hasSession = (raw) =>
  !!raw && typeof raw === "object" && Boolean(raw.accessToken);

async function loadSession(host, accountId) {
  const raw = await storeGet(host, sessionKey(accountId));
  return hasSession(raw) ? raw : null;
}

async function saveSession(host, session, accountId) {
  await storeSet(host, sessionKey(accountId), session);
}

// shared.ts sessionFromGrant 的本插件形：同一套字段 + orgId（设计 3.6）。
// 入参是宿主标准 OAuth 核心归一化后的 token（extra 携带 org_id 等扩展字段）。
function sessionFromToken(host, token, previous) {
  const now = nowOf(host);
  const accessToken = typeof token?.accessToken === "string" ? token.accessToken : "";
  const refreshToken =
    typeof token?.refreshToken === "string" && token.refreshToken
      ? token.refreshToken
      : previous?.refreshToken ?? "";
  const expiresInSec = typeof token?.expiresIn === "number" ? token.expiresIn : 0;
  // 设计 3.6：org_id 随 token 响应回来（supports_org_scope 时）；刷新响应通常不带，
  // 沿用旧会话的 orgId（缺了就缺了，探测回 unknown 写明，不猜）。
  const rawOrgId = token?.extra?.org_id;
  const orgId =
    typeof rawOrgId === "string" && rawOrgId
      ? rawOrgId
      : typeof previous?.orgId === "string"
        ? previous.orgId
        : "";
  if (!accessToken || !expiresInSec) {
    throw new Error("OAuth 服务端返回的 token 响应不完整（缺 access_token 或 expires_in）。");
  }
  return {
    schemaVersion: 1,
    clientId: CLIENT_ID,
    accessToken,
    refreshToken,
    tokenType: "Bearer",
    expiresAtMs: now + expiresInSec * 1000,
    generation: num(previous?.generation ?? 0) + 1,
    loginAtMs: num(previous?.loginAtMs ?? 0) || now,
    refreshedAtMs: now,
    ...(orgId ? { orgId } : {}),
  };
}


// ---------------------------------------------------------------------------
// OAuth Device Grant（设计 3.6 实测形状；loginFlow 三步照 minimax 先例）
// ---------------------------------------------------------------------------

// 上游可能回相对地址（如 /console/device?...）；面板里的 <a href> 会把它
// 拼到网关自己的 origin 上。一律以 device/code 端点所在 origin 解析成绝对 URL。
function absoluteVerificationUri(raw, baseUrl) {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s) return "";
  return new URL(s, baseUrl || DEVICE_CODE_URL).toString();
}

// 3.6：begin POST /console/auth/device/code
// {client_id:"opencode-cli", supports_org_scope:true} →
// {device_code, user_code, verification_uri_complete, expires_in, interval}。
// 请求本身与错误分类走宿主标准 OAuth 核心，插件只保留字段映射与 UA 头。
async function startDeviceAuthorization(host) {
  const deviceCodeUrl = await deviceCodeUrlOf(host);
  let resp;
  try {
    resp = await host.oauth.deviceAuthorize({
      deviceAuthorizationEndpoint: deviceCodeUrl,
      clientId: CLIENT_ID,
      extraParams: { supports_org_scope: "true" },
      headers: { Accept: "application/json", "User-Agent": USER_AGENT },
    });
  } catch (err) {
    const message = String(err?.message ?? err);
    const code = /: ([A-Za-z0-9_.-]+)$/.exec(message)?.[1] ?? message;
    throw new Error(`device code failed (${code})`);
  }
  const userCode = typeof resp.userCode === "string" ? resp.userCode : "";
  const deviceCode = typeof resp.deviceCode === "string" ? resp.deviceCode : "";
  const verificationUri = absoluteVerificationUri(
    (typeof resp.verificationUri === "string" ? resp.verificationUri : "") ||
      (typeof resp.verificationUriComplete === "string" ? resp.verificationUriComplete : ""),
    deviceCodeUrl,
  );
  const expiresInSec = typeof resp.expiresIn === "number" && resp.expiresIn > 0 ? resp.expiresIn : DEFAULT_EXPIRES_IN_SEC;
  const intervalSec = typeof resp.interval === "number" && resp.interval > 0 ? resp.interval : DEFAULT_POLL_INTERVAL_MS / 1000;
  if (!deviceCode || !userCode || !verificationUri) {
    throw new Error("device code 响应格式不对（缺 device_code/user_code/verification_uri）。");
  }
  return {
    deviceCode,
    userCode,
    verificationUri,
    ...(typeof resp.verificationUriComplete === "string" && resp.verificationUriComplete
      ? { verificationUriComplete: absoluteVerificationUri(resp.verificationUriComplete, deviceCodeUrl) }
      : {}),
    expiresInSec,
    intervalSec,
  };
}

// 3.6：poll POST /console/auth/device/token
// {grant_type:"urn:ietf:params:oauth:grant-type:device_code", device_code,
//  client_id:"opencode-cli"} → {access_token, refresh_token, expires_in, org_id?}；
// pending 时 {error}。只答这一问，等待节奏归调用方（宿主核心单次请求，不 sleep）。
// error 按 RFC 8628 码映射（slow_down/expired_token/access_denied；
// authorization_pending 是 RFC 8628 的 pending 码，与 3.6 的 pending{error} 同义）。
async function pollDeviceTokenOnce(host, auth) {
  let token;
  try {
    token = await host.oauth.deviceAccessToken({
      tokenUrl: await deviceTokenUrlOf(host),
      deviceCode: auth.deviceCode,
      clientId: CLIENT_ID,
      headers: { Accept: "application/json", "User-Agent": USER_AGENT },
    });
  } catch (err) {
    const message = String(err?.message ?? err);
    const status = Number(/\(status (\d+)\)/.exec(message)?.[1] ?? 0);
    const code = /: ([A-Za-z0-9_.-]+)$/.exec(message)?.[1] ?? "";
    if (code === "authorization_pending") return { state: "pending" };
    if (code === "slow_down") return { state: "slow_down" };
    if (code === "access_denied") return { state: "denied", message: "授权被拒绝或在浏览器里取消了。" };
    if (code === "expired_token") return { state: "expired", message: "device code 已超时，请重新发起登录。" };
    throw new Error(`轮询被服务端拒绝（${code || `HTTP ${status}`}）。`);
  }
  return { state: "approved", session: sessionFromToken(host, token, null) };
}

// login.ts minimaxLoginFlow 的平移（begin/poll/commit 三步；commit 是唯一落库点）。
export const loginFlow = {
  method: "device",
  label: "OpenCode Go",
  // device code 有效期由服务端 expires_in 给（begin 时算进票据 expiresAtMs）；
  // timeoutMs/pollIntervalMs 给框架兜底（minimax 先例同形：timeoutMs=300000、
  // pollIntervalMs=5000，服务端回 interval 时 poll 的票据 interval 优先）。
  timeoutMs: DEFAULT_EXPIRES_IN_SEC * 1000,
  pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
  async begin(ctx, input) {
    const host = currentHost();
    if (typeof fetch !== "function") throw new Error("宿主未提供 fetch，无法发起设备登录");
    const auth = await startDeviceAuthorization(host);
    return {
      method: "device",
      authorizationUrl: auth.verificationUriComplete || auth.verificationUri,
      userCode: auth.userCode,
      expiresAtMs: nowOf(host) + auth.expiresInSec * 1000,
      message: "请在浏览器中打开上方链接并完成授权，之后此处会自动显示为已登录。",
      // 半凭据原样携带（minimax 同形状）：登录等在面板里的那段时间不落 store。
      state: { auth },
    };
  },
  async poll(ctx, input) {
    const host = currentHost();
    if (typeof fetch !== "function") throw new Error("宿主未提供 fetch，无法轮询设备登录");
    const ticket = input?.ticket;
    const auth = ticket?.state?.auth;
    if (!auth || typeof auth !== "object") throw new Error("登录票据里没有 device 授权状态");
    const r = await pollDeviceTokenOnce(host, auth);
    if (r.state === "approved") return { state: "approved", session: r.session };
    if (r.state === "denied") return { state: "failed", message: r.message };
    if (r.state === "expired") return { state: "expired", message: r.message };
    // pending / slow_down：单次 poll 不长等（一次一轮），框架按 pollIntervalMs
    // 再次调用 poll；等待节奏由宿主/框架掌握，本插件不 sleep。
    if (r.state === "slow_down") return { state: "pending", message: "服务端要求放慢轮询节奏，稍后再试。" };
    return { state: "pending" };
  },
  async commit(ctx, input) {
    const host = currentHost();
    if (!host?.store?.secrets?.set) throw new Error("宿主未提供 host.store，无法保存会话");
    const accountId = String(ctx?.account?.id ?? "opencode-go");
    const session = input?.session;
    await saveSession(host, session, accountId);
    // TS commit 回 providerSecretId(accountId)（无后缀即 session 行键，minimax 同形状）。
    return sessionKey(accountId);
  },
};

// ---------------------------------------------------------------------------
// 刷新（设计 3.6：grant_type=refresh_token，照 minimax ensure 先例的端点/字段面）
// ---------------------------------------------------------------------------

// access 过期（或临过期）且有 refreshToken 时先刷新一次再探测（派单第 3 条；
// 偏离 minimax「请求路径不换令牌」的理由见文件头偏差条 2）。刷新成功把新会话
// 落回同一会话格并继续探测；刷新失败 → unauthorized（提示重新登录）。
const REFRESH_WINDOW_MS = 0; // 只在真过期时刷（expiresAtMs <= now），不提前刷（同 minimax ensure 先例的口径）。

async function refreshSession(host, session, accountId) {
  let token;
  try {
    token = await host.oauth.refresh({
      tokenUrl: await deviceTokenUrlOf(host),
      refreshToken: session.refreshToken,
      clientId: CLIENT_ID,
      headers: { Accept: "application/json", "User-Agent": USER_AGENT },
    });
  } catch {
    return null;
  }
  const next = sessionFromToken(host, token, session);
  await saveSession(host, next, accountId);
  return next;
}

// ---------------------------------------------------------------------------
// quotaProbe（设计 3.1/3.2/3.5/3.6：go/status 三窗 + 七态映射）
// ---------------------------------------------------------------------------

// TS quota-state.ts quotaProbe：造一次探测结果的唯一入口（state/message/views/
// recoverAt 四格）。
function makeProbe(state, message, extra = {}) {
  return {
    state,
    views: extra.views ?? [],
    recoverAt: extra.recoverAt ?? null,
    message,
  };
}

const RELOGIN_HINT = "会话已失效，请在面板上重新登录这个账号。";

// 三窗条目化（设计 3.2：usedPercent = usedMicroCents/limitMicroCents×100，
// remainingPercent = 100 - usedPercent，limit 0 或缺档跳过该窗；resetsAt ISO → 毫秒）。
function meterWindows(meters) {
  if (!isPlainObject(meters)) return [];
  const windows = [];
  for (const { meter, label, kind } of METER_WINDOWS) {
    const m = meters[meter];
    if (!isPlainObject(m)) continue;
    const limit = num(m.limitMicroCents);
    if (!(limit > 0)) continue;
    const used = num(m.usedMicroCents);
    windows.push({
      label,
      kind,
      remainingPercent: Math.max(0, Math.min(100, 100 - Math.round((used / limit) * 100))),
      resetsAt: parseAtMs(m.resetsAt),
    });
  }
  return windows;
}

// 探测一次。账号身份走 ctx.account.id，平台走 ctx.platform；upstreamId
// 供 views 分组（tokenrhythm 先例同形）。
export async function quotaProbe(ctx, input) {
  const host = currentHost();
  const acct = acctOfCtx(ctx, input);
  const accountId = String(acct?.accountId ?? acct?.id ?? "");
  const upstreamId = String(acct?.platform ?? acct?.upstreamId ?? accountId);
  if (!host) {
    return makeProbe("unknown", "宿主未绑定 host，无法查询 OpenCode Go 额度");
  }
  try {
    const session = await loadSession(host, accountId);
    if (!session) {
      // 设计 3.1：无会话 → missing（不回退 Console key 直调，定版单路 OAuth）。
      return makeProbe("missing", "还没有登录 OpenCode Go 账号，无法查询额度。");
    }

    let accessToken = String(session.accessToken ?? "");
    // 设计 3.6 刷新通道：access 过期且有 refreshToken 时先刷新一次再探测；
    // 刷新失败 → unauthorized。
    if (session.expiresAtMs && num(session.expiresAtMs) <= nowOf(host) + REFRESH_WINDOW_MS) {
      if (!session.refreshToken) {
        return makeProbe("unauthorized", RELOGIN_HINT);
      }
      const refreshed = await refreshSession(host, session, accountId).catch(() => null);
      if (!refreshed) {
        return makeProbe("unauthorized", `刷新会话失败。${RELOGIN_HINT}`);
      }
      accessToken = refreshed.accessToken;
    }

    // 设计 3.6：orgId 缺失 → unknown 写明（不发请求、不猜 org）。刷新过时用刷新后的 orgId，
    // 批准之后始终取当前会话格的 orgId（单次读格）。
    const current = await loadSession(host, accountId);
    const orgHeader = typeof current?.orgId === "string" ? current.orgId : "";
    if (!orgHeader) {
      return makeProbe("unknown", "会话里没有 orgId（org_id），无法调用 go/status 额度接口。");
    }

    // 设计 3.5/3.6：GET /console/api/go/status，带 Authorization: Bearer <access>
    // 与 x-org-id: <orgId>；UA 发 "opencode/cli"（3.6 版本无关形）。
    const r = await fetch(await goStatusUrlOf(host), {
      method: "GET",
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${accessToken}`,
        "x-org-id": orgHeader,
        "User-Agent": USER_AGENT,
      },
    });
    const status = r.status;
    const text = await readBodyText(r);

    if (status === 401) {
      return makeProbe("unauthorized", `Console 会话被拒绝（HTTP 401）。${RELOGIN_HINT}`);
    }
    if (status === 403) {
      // 设计 3.4 面板提示面：403 带 missing_scope 信封时透传 required_scope，
      // 让面板告诉用户缺哪个 scope（设计 2 错误面同条）。
      const body = parseJson(text);
      const requiredScope =
        (isPlainObject(body) && (body?.details?.required_scope ?? body?.required_scope)) || "";
      const scopeHint = requiredScope ? `（缺 ${requiredScope} scope）` : "";
      return makeProbe("blocked", `上游拒绝了这次探测（HTTP 403）${scopeHint}。`);
    }
    if (status === 429) {
      const retryMs = retryAfterMsOf(host, r.headers, text);
      return makeProbe("rate_limited", `额度接口被限流（HTTP 429）。`, {
        recoverAt: retryMs == null ? null : nowOf(host) + retryMs,
      });
    }
    if (status === 503 || !r.ok) {
      return makeProbe("unknown", `额度接口答了 HTTP ${status}，拿不到三窗用量。`);
    }

    const body = parseJson(text);
    const meters = body?.access?.meters;
    if (!isPlainObject(meters)) {
      return makeProbe("unknown", "额度接口的答复里没有 access.meters，拿不到三窗用量。");
    }
    const windows = meterWindows(meters);
    if (!windows.length) {
      return makeProbe("unknown", "额度接口没有可算百分比的窗口（各档 limit 缺失或为 0）。");
    }
    return makeProbe("ok", `OpenCode Go 三窗用量已取到（共 ${windows.length} 窗）。`, {
      views: [{ upstreamId, accountId, tokenPlan: { windows } }],
    });
  } catch (e) {
    // 不许 reject：翻不动的都归 unknown（tokenrhythm 先例同纪律）。
    const message = `查询 OpenCode Go 额度时抛出异常：${describeThrow(e)}`;
    try {
      host.log?.warn?.(`[opencode-go] quotaProbe ${accountId}: ${message}`);
    } catch {}
    return makeProbe("unknown", message);
  }
}
