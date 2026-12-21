// plugins/mcp-oauth/index.js — 通用 MCP OAuth 2.1 插件（设计 §5.3）。
//
// 宿主只认三个导出：loginFlow（browser 三步 begin/poll/commit）、
// mcpAuthHeaders（每个上游请求前取认证头）、mcpAuthRefresh（收到 401 时刷新
// 一次）。OAuth 协议本身由宿主 host.oauth 提供（受保护资源元数据、授权服务器
// 元数据、DCR、PKCE S256、换令牌与刷新都由 OAuth SDK 实现并在宿主沙箱内发请求）；
// 插件负责这次登录的编排：客户端注册优先级（预注册 > 缓存 > CIMD > DCR）、
// RFC 8707 resource、RFC 9207 iss 校验、handoff 轮询、refresh_token 轮换与
// 会话落盘。核心不解析任何厂商参数。
//
// 凭据只在账号作用域 store 里：会话写 session:provider:<accountId>，客户端注册
// 写 oauth:client:<issuer>。日志与错误文案不含令牌或授权码。
export const manifest = {
  id: "mcp-oauth",
  api: "^1",
  version: "1.0.0",
  kind: "mcp",
  label: "MCP OAuth",
  login: "browser",
  // 授权服务器由目标 MCP 服务器的元数据决定，没有固定域名可列；宿主仍按
  // https 与私网拒绝做 SSRF 兜底。
  allowedHosts: ["*"],
  mcpAuth: { id: "mcp-oauth", label: "OAuth 2.1" },
};

const SESSION_PREFIX = "session:provider:";
const CLIENT_PREFIX = "oauth:client:";
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
// 提前 30 秒判过期：时钟偏差内的令牌不再拿去发上游。
const EXPIRY_SKEW_MS = 30 * 1000;
const METADATA_TIMEOUT_MESSAGE = "读取授权服务器元数据失败。";
const TOKEN_FAILED_MESSAGE = "换取令牌失败，请重新发起登录。";
const ERROR_GENERIC_MESSAGE = "授权被拒绝或在浏览器里取消了。";

class McpOAuthError extends Error {
  constructor(code, message, status = 502) {
    super(message);
    this.name = "McpOAuthError";
    this.code = code;
    this.status = status;
  }
}

function fail(code, message, status = 502) {
  throw new McpOAuthError(code, message, status);
}

function requireHost(hostArg) {
  // 宿主可用首参给 host（既有四家形状），也可在 __bindHost 后从模块里取。
  const host = hostArg ?? currentHost();
  if (!host || !host.http || typeof host.http.fetch !== "function") {
    fail("config", "宿主未提供 host.http.fetch，无法完成 OAuth 登录", 500);
  }
  return host;
}

function requireOAuthHost(hostArg) {
  const host = requireHost(hostArg);
  // OAuth 协议细节（PKCE、DCR、令牌请求）走宿主 SDK 适配层：插件不再自己拼
  // 请求，也就不会绕过宿主的 allowlist/SSRF 沙箱。
  if (!host.oauth || typeof host.oauth.pkce !== "function") {
    fail("config", "宿主未提供 host.oauth，无法完成 OAuth 登录", 500);
  }
  return host;
}

let boundHost = null;

export function __bindHost(host) {
  boundHost = host;
}

function currentHost() {
  if (boundHost) return boundHost;
  // 宿主的两种接线都认：有的把 host 当首参传，有的把它暴露成运行时全局。
  // 全局这条是既有插件形状（forward/loginFlow 都直接调用 host.now()）。
  const globalHost = typeof globalThis === "object" && globalThis ? globalThis.host : null;
  if (globalHost && globalHost.http && typeof globalHost.http.fetch === "function") return globalHost;
  return null;
}

function nowOf(host) {
  const value = host.now ? host.now() : Date.now();
  const n = Number(value);
  return Number.isFinite(n) ? n : Date.now();
}

function logDebug(host, message, fields) {
  host.log?.debug?.(`[mcp-oauth] ${message}`, fields ?? {});
}

function logWarn(host, message, fields) {
  host.log?.warn?.(`[mcp-oauth] ${message}`, fields ?? {});
}

function randomToken(host, bytes) {
  // host.crypto.randomBytes 返回无填充 base64url，正好当登录用的 state；
  // 缺它时退回 uuid 拼接。
  if (host.crypto && typeof host.crypto.randomBytes === "function") {
    const value = host.crypto.randomBytes(bytes);
    if (typeof value === "string" && value.length >= 16) return value;
  }
  const uuid = host.uuid ? String(host.uuid()) : String(Math.random()).slice(2);
  return `${uuid}${host.uuid ? String(host.uuid()) : ""}`.replace(/-/g, "");
}



function responseHeaderMap(headers) {
  const map = {};
  if (!headers || typeof headers !== "object") return map;
  for (const [key, value] of Object.entries(headers)) {
    map[String(key).toLowerCase()] = typeof value === "string" ? value : String(value ?? "");
  }
  return map;
}

async function fetchText(host, url, opts) {
  const res = await host.http.fetch(url, opts ?? {});
  return {
    status: Number(res?.status ?? 0),
    headers: responseHeaderMap(res?.headers),
    body: typeof res?.body === "string" ? res.body : "",
  };
}

async function fetchJson(host, url, opts) {
  const res = await fetchText(host, url, opts);
  let json = null;
  try {
    json = res.body ? JSON.parse(res.body) : null;
  } catch {
    json = null;
  }
  return { ...res, json };
}

function parseUrl(host, raw) {
  try {
    return new URL(raw);
  } catch {
    fail("config", "目标 MCP 服务器地址不合法。", 400);
  }
  return null;
}

// canonicalUri 把目标地址归一成 RFC 8707 的 resource 值：去掉默认端口与末尾
// 斜杠，保留路径。
function canonicalUri(host, raw) {
  const u = parseUrl(host, raw);
  const path = u.pathname === "/" ? "" : u.pathname.replace(/\/+$/, "");
  return `${u.origin}${path}`;
}


function formEncode(fields) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null || value === "") continue;
    params.set(key, String(value));
  }
  return params.toString();
}

// oauthFailure logs the scrubbed host error and maps the two security
// verdicts to their own messages; everything else is an unavailable metadata
// document.
function oauthFailure(host, op, err) {
  const message = String(err?.message ?? err ?? "");
  logWarn(host, op, { error: message });
  if (message.includes("protected resource metadata is for another resource")) {
    return "受保护资源声明的地址与目标 MCP 服务器不一致。";
  }
  if (
    message.includes("not in manifest allowedHosts") ||
    message.includes("non-public address") ||
    message.includes("is loopback") ||
    message.includes("scheme")
  ) {
    return "该 OAuth 地址被宿主沙箱拒绝。";
  }
  return METADATA_TIMEOUT_MESSAGE;
}

// discoverProtectedResource 取受保护资源元数据（RFC 9728）。候选顺序（401 质询
// 优先、再路径插入式 well-known、最后根 well-known）与资源一致性校验都在宿主的
// OAuth SDK 适配层里，插件只把失败映射成稳定文案。
async function discoverProtectedResource(host, serverUrl) {
  try {
    return await host.oauth.discoverProtectedResource({ serverUrl });
  } catch (err) {
    fail("metadata", oauthFailure(host, "protected resource discovery failed", err));
  }
  return null;
}

// discoverAuthorizationServer 取授权服务器元数据（RFC 8414 / OIDC Discovery）；
// issuer 与发现地址的一致性由宿主校验，不一致即拒绝采用。
async function discoverAuthorizationServer(host, issuer) {
  const trimmed = String(issuer ?? "").replace(/\/+$/, "");
  if (!trimmed) fail("metadata", METADATA_TIMEOUT_MESSAGE);
  try {
    return await host.oauth.discoverAuthorizationServer({ issuer: trimmed });
  } catch (err) {
    fail("metadata", oauthFailure(host, "authorization server discovery failed", err));
  }
  return null;
}

async function clientRegistrationOf(host, ctx, issuer, meta, redirectUri) {
  const configuredId = host.config?.get ? host.config.get("MCP_OAUTH_CLIENT_ID") : null;
  const configuredSecret = host.config?.get ? host.config.get("MCP_OAUTH_CLIENT_SECRET") : null;
  if (typeof configuredId === "string" && configuredId.trim() !== "") {
    // 预注册客户端优先：管理员已经在授权服务器上登记过这个回调地址。
    return {
      clientId: configuredId.trim(),
      clientSecret: typeof configuredSecret === "string" && configuredSecret.trim() !== "" ? configuredSecret.trim() : undefined,
      source: "preconfigured",
    };
  }
  const stored = await loadClientRegistration(host, ctx.accountId, issuer);
  if (stored) return { ...stored, source: "stored" };

  const metadataUrl = host.config?.get ? host.config.get("MCP_OAUTH_CLIENT_METADATA_URL") : null;
  if (meta.client_id_metadata_document_supported === true && typeof metadataUrl === "string" && metadataUrl.trim() !== "") {
    // CIMD：客户端身份就是那份元数据文档的 URL。
    return { clientId: metadataUrl.trim(), source: "cimd" };
  }

  const endpoint = meta.registration_endpoint;
  if (typeof endpoint !== "string" || endpoint === "") {
    fail("client_registration", "授权服务器没有可用的客户端注册方式，请在设置里配置 MCP_OAUTH_CLIENT_ID。");
  }
  const wantsSecret = typeof configuredSecret === "string" && configuredSecret.trim() !== "";
  let registration;
  try {
    // DCR 的请求体形状、响应字段解码都在宿主 SDK 适配层里（RFC 7591）。
    registration = await host.oauth.registerClient({
      registrationUrl: endpoint,
      redirectUri,
      clientName: "AgentFacade MCP OAuth",
      authMethod: wantsSecret ? "client_secret_post" : "none",
      grantTypes: ["authorization_code", "refresh_token"],
      responseTypes: ["code"],
    });
  } catch {
    fail("client_registration", "动态客户端注册失败。");
  }
  if (typeof registration.clientId !== "string" || registration.clientId === "") {
    fail("client_registration", "动态客户端注册失败。");
  }
  const record = {
    clientId: registration.clientId,
    clientSecret: typeof registration.clientSecret === "string" && registration.clientSecret !== "" ? registration.clientSecret : undefined,
    authMethod: typeof registration.authMethod === "string" ? registration.authMethod : "",
    issuer,
  };
  await saveClientRegistration(host, ctx.accountId, issuer, record);
  return { ...record, source: "dcr" };
}

function clientRegistrationKey(issuer) {
  return CLIENT_PREFIX + String(issuer).replace(/\/+$/, "");
}

async function loadClientRegistration(host, accountId, issuer) {
  if (!host.store?.get) return null;
  const value = await host.store.get(clientRegistrationKey(issuer));
  if (!value || typeof value !== "object") return null;
  // 授权服务器变化时不得复用旧客户端：键里已经带 issuer，这里再校验一次。
  if (String(value.issuer ?? "").replace(/\/+$/, "") !== String(issuer).replace(/\/+$/, "")) return null;
  if (typeof value.clientId !== "string" || value.clientId === "") return null;
  return {
    clientId: value.clientId,
    clientSecret: typeof value.clientSecret === "string" ? value.clientSecret : undefined,
    authMethod: typeof value.authMethod === "string" ? value.authMethod : "",
    issuer: value.issuer,
  };
}

async function saveClientRegistration(host, accountId, issuer, registration) {
  if (!host.store?.set) return;
  await host.store.set(clientRegistrationKey(issuer), { ...registration, issuer });
}

function resourceMatches(host, declared, serverUrl) {
  if (typeof declared !== "string" || declared === "") return true;
  // 受保护资源声明的 resource 必须指向目标 MCP 服务器；否则令牌是给别人的。
  const left = canonicalUri(host, declared);
  const right = canonicalUri(host, serverUrl);
  return left === right;
}

function scopeFrom(host, ctx, resourceMetadata) {
  // 不擅自请求 scopes_supported 全集：只用质询/上下文里的最小权限 scope。
  const challenge = String(ctx?.challenge ?? "").trim();
  if (challenge) return challenge;
  const scopes = resourceMetadata?.scopes_supported;
  if (Array.isArray(scopes) && scopes.length === 1 && typeof scopes[0] === "string") {
    return scopes[0];
  }
  return "";
}

const LOOPBACK_REDIRECT_URI = "http://localhost/mcp/oauth/callback";

function isLoopbackHostname(hostname) {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "::1";
}

// usableOriginRedirect only trusts an origin the authorization server can
// safely redirect back to: https, or http on a loopback host. A panel served
// on a LAN IP over http cannot be a registered OAuth redirect URI.
function usableOriginRedirect(origin) {
  if (origin === "") return "";
  try {
    const u = new URL(origin);
    if (u.protocol === "https:") return `${origin.replace(/\/+$/, "")}/mcp/oauth/callback`;
    if (u.protocol === "http:" && isLoopbackHostname(u.hostname)) {
      return `${origin.replace(/\/+$/, "")}/mcp/oauth/callback`;
    }
  } catch {
    return "";
  }
  return "";
}

function callbackFromHandoffURI(state, raw) {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  let u;
  try {
    u = new URL(raw, state.redirectUri || "http://localhost");
  } catch {
    return null;
  }
  const callback = {};
  for (const key of ["state", "code", "error", "error_description", "iss"]) {
    const value = u.searchParams.get(key);
    if (value !== null && value !== "") callback[key] = value;
  }
  return callback;
}

// handoffPoll asks an authorization server's authorization_handoff_endpoint
// for the completion of a login that was approved in a browser that cannot
// reach this gateway (RFC-style server-agent flow). It returns null while the
// flow is still pending, the callback fields once complete, or an object with
// __error when the server rejected the request outright.
async function handoffPoll(host, state) {
  const endpoint = String(state.authorizationHandoffEndpoint ?? "").trim();
  if (endpoint === "" || !state.state || !state.codeChallenge) return null;
  let res;
  try {
    res = await fetchJson(host, endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: formEncode({ state: state.state, code_challenge: state.codeChallenge }),
    });
  } catch {
    return null;
  }
  if (res.status === 400) {
    return { __error: "授权服务拒绝了登录请求，请重新发起登录。" };
  }
  if (res.status !== 200 || !res.json) return null;
  if (String(res.json.status ?? "") !== "complete") return null;
  const callback = callbackFromHandoffURI(state, res.json.callback_uri);
  if (!callback) return { __error: ERROR_GENERIC_MESSAGE };
  return callback;
}

function callbackIssuerOK(recordedIssuer, callbackIssuer, required) {
  if (callbackIssuer === "") return required !== true;
  return callbackIssuer === recordedIssuer;
}

async function beginFlow(host, ctx) {
  const serverUrl = String(ctx?.serverUrl ?? "").trim();
  if (serverUrl === "") {
    fail("config", "MCP 服务器没有配置上游地址，无法发起 OAuth 登录。", 400);
  }
  const origin = String(ctx?.origin ?? "").trim();
  const configuredRedirect = host.config?.get ? host.config.get("MCP_OAUTH_REDIRECT_URI") : null;
  const originRedirect = usableOriginRedirect(origin);
  const configured = String(configuredRedirect ?? "").trim();

  const protectedResource = await discoverProtectedResource(host, serverUrl);
  const servers = protectedResource?.metadata?.authorization_servers;
  if (!Array.isArray(servers) || servers.length === 0) {
    fail("metadata", METADATA_TIMEOUT_MESSAGE);
  }
  const issuer = String(servers[0] ?? "").replace(/\/+$/, "");
  if (issuer === "") fail("metadata", METADATA_TIMEOUT_MESSAGE);
  // 二道防线：宿主已按 RFC 9728 拒绝 resource 不一致的文档。
  if (!resourceMatches(host, protectedResource.metadata.resource, serverUrl)) {
    fail("metadata", "受保护资源声明的地址与目标 MCP 服务器不一致。");
  }
  const meta = await discoverAuthorizationServer(host, issuer);
  const authorizationEndpoint = String(meta.authorization_endpoint ?? "");
  const tokenEndpoint = String(meta.token_endpoint ?? "");
  const handoffEndpoint = String(meta.authorization_handoff_endpoint ?? "").trim();
  const redirectUri = originRedirect || configured || (handoffEndpoint !== "" ? LOOPBACK_REDIRECT_URI : "");
  if (redirectUri === "") {
    fail("config", "没有可用的回调地址：请从面板发起登录，或配置 MCP_OAUTH_REDIRECT_URI。", 400);
  }
  if (authorizationEndpoint === "" || tokenEndpoint === "") {
    fail("metadata", "授权服务器元数据缺少授权或令牌端点。");
  }
  const registration = await clientRegistrationOf(host, ctx, issuer, meta, redirectUri);

  // PKCE 的 verifier 与 S256 challenge 由宿主的 x/oauth2 生成器算，插件不自己
  // 哈希；verifier 只留在这次登录的票据里，commit 之前不进 store。
  const pkce = await host.oauth.pkce();
  const state = randomToken(host, 16);
  const resource = canonicalUri(host, serverUrl);
  const scope = scopeFrom(host, ctx, protectedResource.metadata);
  // 授权 URL 由宿主按 RFC 6749 §4.1.1 + PKCE + RFC 8707 拼好，插件只给参数。
  const authorizationUrl = await host.oauth.authorizationUrl({
    authorizationEndpoint,
    clientId: registration.clientId,
    redirectUri,
    state,
    codeChallenge: pkce.challenge,
    resource,
    scope,
  });
  return {
    method: "browser",
    authorizationUrl,
    expiresAtMs: nowOf(host) + LOGIN_WINDOW_MS,
    message: "在浏览器完成授权后自动继续。",
    state: {
      state,
      verifier: pkce.verifier,
      redirectUri,
      serverUrl,
      resource,
      issuer,
      tokenEndpoint,
      authorizationEndpoint,
      clientId: registration.clientId,
      clientSecret: registration.clientSecret,
      clientAuthMethod: registration.authMethod ?? "",
      scope,
      codeChallenge: pkce.challenge,
      issRequired: meta.authorization_response_iss_parameter_supported === true,
      authorizationHandoffEndpoint: handoffEndpoint,
    },
  };
}


// exchangeWithHost 用宿主 SDK 适配层换令牌：form 编码、client 认证方式、PKCE
// verifier 与 RFC 8707 resource 都由宿主按协议填，插件只给这次登录的凭证。
async function exchangeWithHost(host, ticket, code) {
  return host.oauth.exchangeCode({
    tokenUrl: ticket.tokenEndpoint,
    code,
    redirectUri: ticket.redirectUri,
    codeVerifier: ticket.verifier,
    clientId: ticket.clientId,
    clientSecret: ticket.clientSecret,
    authMethod: ticket.clientAuthMethod,
    resource: ticket.resource,
  });
}

// sessionFromToken 把宿主的令牌结果摊成账号会话：令牌字段是宿主的（camelCase、
// 到期时刻按宿主时钟算），issuer/端点/客户端身份是这次登录票据里记下的。
function sessionFromToken(ticket, token) {
  const accessToken = typeof token?.accessToken === "string" ? token.accessToken : "";
  if (accessToken === "") return null;
  const declaredIssuer = typeof token.issuer === "string" ? token.issuer.replace(/\/+$/, "") : "";
  if (declaredIssuer !== "" && declaredIssuer !== String(ticket.issuer).replace(/\/+$/, "")) return null;
  const expiresAtMs = Number(token.expiresAtMs);
  return {
    accessToken,
    refreshToken: typeof token.refreshToken === "string" && token.refreshToken !== "" ? token.refreshToken : undefined,
    tokenType: typeof token.tokenType === "string" && token.tokenType !== "" ? token.tokenType : "Bearer",
    expiresAtMs: Number.isFinite(expiresAtMs) && expiresAtMs > 0 ? expiresAtMs : 0,
    issuer: ticket.issuer,
    clientId: ticket.clientId,
    clientSecret: ticket.clientSecret,
    clientAuthMethod: ticket.clientAuthMethod ?? "",
    tokenEndpoint: ticket.tokenEndpoint,
    resource: ticket.resource,
    scope: typeof token.scope === "string" && token.scope !== "" ? token.scope : ticket.scope,
  };
}

// ticketStateOf 把宿主给的票据摊平成 begin state 的字段。
// 宿主把 begin 返回的 state 列表摊平进 poll（loginTicketOf 去掉 kind），所以
// ticket 本身就是这些字段；但回调可能落在 ticket.callback，也可能在
// ticket.state.callback（宿主把整个 state 原样挂着时）。两种都认。
function ticketStateOf(ticket) {
  if (!ticket || typeof ticket !== "object") return {};
  const nested = ticket.state;
  if (nested && typeof nested === "object") return { ...ticket, ...nested };
  return { ...ticket };
}

async function pollFlow(host, ctx, ticket) {
  const state = ticketStateOf(ticket);
  let callback = state.callback;
  if (!callback || typeof callback !== "object") {
    const handoff = await handoffPoll(host, state);
    if (handoff && typeof handoff.__error === "string") {
      return { state: "failed", message: handoff.__error };
    }
    if (!handoff) return { state: "pending" };
    callback = handoff;
  }
  const recordedIssuer = String(state.issuer ?? "").replace(/\/+$/, "");
  const callbackIssuer = String(callback.iss ?? "").replace(/\/+$/, "");
  const issOK = callbackIssuerOK(recordedIssuer, callbackIssuer, state.issRequired === true);

  if (typeof callback.error === "string" && callback.error !== "") {
    // RFC 9207 要求错误响应也校验 iss；元数据声明不支持时，缺失 iss 可以接受，
    // 但一旦带了 iss 就必须与记录的 issuer 一致，且不采用 error_description。
    if (!issOK) {
      return { state: "failed", message: ERROR_GENERIC_MESSAGE };
    }
    if (callback.error === "access_denied") {
      return { state: "failed", message: ERROR_GENERIC_MESSAGE };
    }
    return { state: "failed", message: "授权服务器返回了错误，请重新发起登录。" };
  }
  const code = typeof callback.code === "string" ? callback.code : "";
  if (code === "") return { state: "failed", message: ERROR_GENERIC_MESSAGE };
  if (String(callback.state ?? "") !== String(state.state ?? "") || !issOK) {
    // state 或 iss 不符：这张授权码不属于这次登录。
    return { state: "failed", message: ERROR_GENERIC_MESSAGE };
  }

  let token;
  try {
    token = await exchangeWithHost(host, state, code);
  } catch {
    // 令牌响应正文里是令牌，错误只报状态类别，不回显正文。
    return { state: "failed", message: TOKEN_FAILED_MESSAGE };
  }
  const session = sessionFromToken(state, token);
  if (!session) return { state: "failed", message: TOKEN_FAILED_MESSAGE };
  return { state: "approved", session };
}

async function exchangeCodeFlow(host, ctx, code) {
  const ticket = ctx?.ticket;
  if (!ticket || typeof ticket !== "object") {
    fail("config", "没有这次登录的票据，无法用授权码回填。", 400);
  }
  const state = ticketStateOf(ticket);
  if (!state.tokenEndpoint || !state.clientId || !state.redirectUri || !state.verifier) {
    fail("config", "登录票据缺少换令牌所需的信息。", 400);
  }
  let token;
  try {
    token = await exchangeWithHost(host, state, String(code ?? ""));
  } catch {
    fail("token", TOKEN_FAILED_MESSAGE);
  }
  const session = sessionFromToken(state, token);
  if (!session) fail("token", TOKEN_FAILED_MESSAGE);
  return { ok: true, session };
}

export const loginFlow = {
  method: "browser",
  label: "mcp-oauth",
  async begin(hostArg, ctx) {
    const host = requireOAuthHost(hostArg);
    return beginFlow(host, ctx);
  },
  async poll(hostArg, ctx, ticket) {
    const host = requireOAuthHost(hostArg);
    return pollFlow(host, ctx, ticket);
  },
  async commit(hostArg, ctx, session) {
    const host = requireHost(hostArg);
    if (!host.store?.set) fail("config", "宿主未提供 host.store，无法保存会话", 500);
    const accessToken = typeof session?.accessToken === "string" ? session.accessToken : "";
    if (accessToken === "") fail("session", "登录结果里没有 access_token。");
    const accountId = String(ctx?.accountId ?? ctx?.id ?? "");
    if (accountId === "") fail("config", "缺少账号，无法保存会话。", 400);
    const key = SESSION_PREFIX + accountId;
    await host.store.set(key, session);
    return key;
  },
  async exchangeCode(hostArg, ctx, code) {
    const host = requireOAuthHost(hostArg);
    return exchangeCodeFlow(host, ctx, code);
  },
};

async function loadSession(host, accountId) {
  if (!host.store?.get) return null;
  const value = await host.store.get(SESSION_PREFIX + accountId);
  if (!value || typeof value !== "object") return null;
  return value;
}

function sessionExpired(host, session) {
  const expiresAtMs = Number(session.expiresAtMs ?? 0);
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= 0) return false;
  return expiresAtMs <= nowOf(host) + EXPIRY_SKEW_MS;
}

export async function mcpAuthHeaders(hostArg, ctx) {
  const host = requireHost(hostArg);
  const accountId = String(ctx?.accountId ?? "");
  const session = await loadSession(host, accountId);
  if (!session) return { state: "missing", headers: {} };
  const accessToken = typeof session.accessToken === "string" ? session.accessToken : "";
  if (accessToken === "") return { state: "missing", headers: {} };
  if (sessionExpired(host, session)) {
    // 过期就当 expired：有 refresh_token 的可以在 401 时刷新，没有的刷新会清掉。
    return { state: "expired", headers: {} };
  }
  return { state: "ready", headers: { Authorization: `Bearer ${accessToken}` } };
}

async function clearSession(host, accountId) {
  if (!host.store?.set) return;
  await host.store.set(SESSION_PREFIX + accountId, null);
}

export async function mcpAuthRefresh(hostArg, ctx, challenge) {
  const host = requireOAuthHost(hostArg);
  const accountId = String(ctx?.accountId ?? "");
  const session = await loadSession(host, accountId);
  if (!session) return { state: "missing", headers: {} };
  const refreshToken = typeof session.refreshToken === "string" ? session.refreshToken : "";
  if (refreshToken === "") {
    await clearSession(host, accountId);
    return { state: "expired", headers: {} };
  }
  let token;
  try {
    token = await host.oauth.refresh({
      tokenUrl: session.tokenEndpoint,
      refreshToken,
      clientId: session.clientId,
      clientSecret: session.clientSecret,
      authMethod: session.clientAuthMethod,
      resource: session.resource,
    });
  } catch {
    // 刷新失败：清掉失效会话，绝不再用旧 access_token 发上游。
    await clearSession(host, accountId);
    return { state: "expired", headers: {} };
  }
  const refreshed = sessionFromToken(session, token);
  if (!refreshed) {
    await clearSession(host, accountId);
    return { state: "expired", headers: {} };
  }
  // refresh_token 轮换：服务器给了新的就用新的，没给就保留旧的。
  const next = {
    ...session,
    ...refreshed,
    refreshToken: refreshed.refreshToken ?? refreshToken,
  };
  if (host.store?.set) await host.store.set(SESSION_PREFIX + accountId, next);
  logDebug(host, "session refreshed", { accountId });
  return { state: "ready", headers: { Authorization: `Bearer ${next.accessToken}` } };
}
