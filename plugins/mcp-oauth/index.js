// plugins/mcp-oauth/index.js — 通用 MCP OAuth 2.1 插件（设计 §5.3）。
//
// 宿主只认三个导出：loginFlow（browser 三步 begin/poll/commit）、
// mcpAuthHeaders（每个上游请求前取认证头）、mcpAuthRefresh（收到 401 时刷新
// 一次）。OAuth 细节全在这里：受保护资源元数据、授权服务器元数据、客户端注册
// 优先级（预注册 > CIMD > DCR）、PKCE S256、RFC 8707 resource、RFC 9207 iss
// 校验、refresh_token 轮换。核心不解析任何厂商参数。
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
  // host.crypto.randomBytes 返回无填充 base64url（RFC 7636 允许的字符集），
 // 正好当 PKCE verifier 与 state 用；缺它时退回 uuid 拼接。
  if (host.crypto && typeof host.crypto.randomBytes === "function") {
    const value = host.crypto.randomBytes(bytes);
    if (typeof value === "string" && value.length >= 16) return value;
  }
  const uuid = host.uuid ? String(host.uuid()) : String(Math.random()).slice(2);
  return `${uuid}${host.uuid ? String(host.uuid()) : ""}`.replace(/-/g, "");
}

function pkceChallenge(host, verifier) {
  if (host.crypto && typeof host.crypto.sha256 === "function") {
    return host.crypto.sha256(verifier);
  }
  fail("config", "宿主未提供 host.crypto.sha256，无法生成 PKCE challenge", 500);
}

function headerOf(headers, name) {
  if (!headers || typeof headers !== "object") return "";
  const wanted = String(name).toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (String(key).toLowerCase() === wanted) {
      return typeof value === "string" ? value : String(value ?? "");
    }
  }
  return "";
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

function wellKnownCandidates(host, serverUrl) {
  const u = parseUrl(host, serverUrl);
  const path = u.pathname === "/" ? "" : u.pathname.replace(/\/+$/, "");
  return [
    `${u.origin}/.well-known/oauth-protected-resource${path}`,
    `${u.origin}/.well-known/oauth-protected-resource`,
  ];
}

function formEncode(fields) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null || value === "") continue;
    params.set(key, String(value));
  }
  return params.toString();
}

// resourceMetadataFromChallenge 解析 401 的 WWW-Authenticate 里的
// resource_metadata="..."（RFC 9728）；解析失败返回空串。
function resourceMetadataFromChallenge(value) {
  const text = String(value ?? "");
  const match = text.match(/resource_metadata\s*=\s*"([^"]+)"/i);
  return match ? match[1] : "";
}

async function probeResourceMetadataUrl(host, serverUrl) {
  try {
    const res = await fetchText(host, serverUrl, {
      method: "GET",
      headers: { Accept: "application/json, text/event-stream" },
    });
    if (res.status !== 401) return "";
    return resourceMetadataFromChallenge(headerOf(res.headers, "www-authenticate"));
  } catch {
    return "";
  }
}

// discoverProtectedResource 取受保护资源元数据：先看 401 质询给的 URL，再按
// RFC 9728 的路径插入式 well-known，最后退到根 well-known。
async function discoverProtectedResource(host, serverUrl) {
  const tried = new Set();
  const urls = [];
  const fromChallenge = await probeResourceMetadataUrl(host, serverUrl);
  if (fromChallenge) urls.push(fromChallenge);
  urls.push(...wellKnownCandidates(host, serverUrl));
  for (const url of urls) {
    if (tried.has(url)) continue;
    tried.add(url);
    const res = await fetchJson(host, url, {
      method: "GET",
      headers: { Accept: "application/json" },
    });
    if (res.status < 200 || res.status >= 300 || !res.json) continue;
    const servers = Array.isArray(res.json.authorization_servers) ? res.json.authorization_servers : [];
    if (servers.length === 0) continue;
    return { metadata: res.json, url };
  }
  fail("metadata", METADATA_TIMEOUT_MESSAGE);
  return null;
}

// discoverAuthorizationServer 取授权服务器元数据并校验 issuer 与声明一致
// （RFC 8414 / OIDC Discovery）。
async function discoverAuthorizationServer(host, issuer) {
  const trimmed = String(issuer ?? "").replace(/\/+$/, "");
  if (!trimmed) fail("metadata", METADATA_TIMEOUT_MESSAGE);
  const candidates = [
    `${trimmed}/.well-known/oauth-authorization-server`,
    `${trimmed}/.well-known/openid-configuration`,
  ];
  for (const url of candidates) {
    const res = await fetchJson(host, url, { method: "GET", headers: { Accept: "application/json" } });
    if (res.status < 200 || res.status >= 300 || !res.json) continue;
    const declared = String(res.json.issuer ?? "").replace(/\/+$/, "");
    if (declared && declared !== trimmed) {
      // 元数据自称的 issuer 与发现地址不一致：不能采用，否则会拿别人的令牌
      // 端点换令牌。
      logWarn(host, "authorization server metadata issuer mismatch", { url });
      continue;
    }
    return res.json;
  }
  fail("metadata", METADATA_TIMEOUT_MESSAGE);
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
  const res = await fetchJson(host, endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: wantsSecret ? "client_secret_post" : "none",
      client_name: "AgentFacade MCP OAuth",
    }),
  });
  if (res.status < 200 || res.status >= 300 || !res.json || typeof res.json.client_id !== "string") {
    fail("client_registration", "动态客户端注册失败。");
  }
  const registration = {
    clientId: res.json.client_id,
    clientSecret: typeof res.json.client_secret === "string" && res.json.client_secret !== "" ? res.json.client_secret : undefined,
    authMethod: typeof res.json.token_endpoint_auth_method === "string" ? res.json.token_endpoint_auth_method : "",
    issuer,
  };
  await saveClientRegistration(host, ctx.accountId, issuer, registration);
  return { ...registration, source: "dcr" };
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
  const servers = protectedResource.metadata.authorization_servers;
  const issuer = String(servers[0] ?? "").replace(/\/+$/, "");
  if (issuer === "") fail("metadata", METADATA_TIMEOUT_MESSAGE);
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

  const verifier = randomToken(host, 32);
  const challenge = pkceChallenge(host, verifier);
  const state = randomToken(host, 16);
  const resource = canonicalUri(host, serverUrl);
  const scope = scopeFrom(host, ctx, protectedResource.metadata);

  const url = new URL(authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", registration.clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("resource", resource);
  if (scope !== "") url.searchParams.set("scope", scope);

  return {
    method: "browser",
    authorizationUrl: url.toString(),
    expiresAtMs: nowOf(host) + LOGIN_WINDOW_MS,
    message: "在浏览器完成授权后自动继续。",
    state: {
      state,
      verifier,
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
      codeChallenge: challenge,
      issRequired: meta.authorization_response_iss_parameter_supported === true,
      authorizationHandoffEndpoint: handoffEndpoint,
    },
  };
}


// tokenRequest 发起一次令牌请求。两种 grant 共用：错误只报状态码，不回显响应
// 正文（正文里是令牌或授权码）。
async function tokenRequest(host, ticket, fields) {
  const body = formEncode({
    client_id: ticket.clientId,
    ...fields,
    client_secret: ticket.clientSecret,
  });
  const res = await fetchJson(host, ticket.tokenEndpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body,
  });
  return res;
}

function sessionFromTokenPayload(host, ticket, payload) {
  const accessToken = typeof payload.access_token === "string" ? payload.access_token : "";
  if (accessToken === "") return null;
  const declaredIssuer = typeof payload.issuer === "string" ? payload.issuer.replace(/\/+$/, "") : "";
  if (declaredIssuer !== "" && declaredIssuer !== String(ticket.issuer).replace(/\/+$/, "")) return null;
  const expiresIn = Number(payload.expires_in);
  return {
    accessToken,
    refreshToken: typeof payload.refresh_token === "string" ? payload.refresh_token : undefined,
    tokenType: typeof payload.token_type === "string" && payload.token_type !== "" ? payload.token_type : "Bearer",
    expiresAtMs: Number.isFinite(expiresIn) && expiresIn > 0 ? nowOf(host) + expiresIn * 1000 : 0,
    issuer: ticket.issuer,
    clientId: ticket.clientId,
    clientSecret: ticket.clientSecret,
    tokenEndpoint: ticket.tokenEndpoint,
    resource: ticket.resource,
    scope: typeof payload.scope === "string" ? payload.scope : ticket.scope,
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

  const res = await tokenRequest(host, state, {
    grant_type: "authorization_code",
    code,
    redirect_uri: state.redirectUri,
    code_verifier: state.verifier,
    resource: state.resource,
  });
  if (res.status < 200 || res.status >= 300 || !res.json) {
    return { state: "failed", message: TOKEN_FAILED_MESSAGE };
  }
  const session = sessionFromTokenPayload(host, state, res.json);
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
  const res = await tokenRequest(host, state, {
    grant_type: "authorization_code",
    code: String(code ?? ""),
    redirect_uri: state.redirectUri,
    code_verifier: state.verifier,
    resource: state.resource,
  });
  if (res.status < 200 || res.status >= 300 || !res.json) {
    fail("token", TOKEN_FAILED_MESSAGE);
  }
  const session = sessionFromTokenPayload(host, state, res.json);
  if (!session) fail("token", TOKEN_FAILED_MESSAGE);
  return { ok: true, session };
}

export const loginFlow = {
  method: "browser",
  label: "mcp-oauth",
  async begin(hostArg, ctx) {
    const host = requireHost(hostArg);
    return beginFlow(host, ctx);
  },
  async poll(hostArg, ctx, ticket) {
    const host = requireHost(hostArg);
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
    const host = requireHost(hostArg);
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
  const host = requireHost(hostArg);
  const accountId = String(ctx?.accountId ?? "");
  const session = await loadSession(host, accountId);
  if (!session) return { state: "missing", headers: {} };
  const refreshToken = typeof session.refreshToken === "string" ? session.refreshToken : "";
  if (refreshToken === "") {
    await clearSession(host, accountId);
    return { state: "expired", headers: {} };
  }
  const res = await tokenRequest(host, session, {
    grant_type: "refresh_token",
    refresh_token: refreshToken,
    resource: session.resource,
  });
  if (res.status < 200 || res.status >= 300 || !res.json) {
    // 刷新失败：清掉失效会话，绝不再用旧 access_token 发上游。
    await clearSession(host, accountId);
    return { state: "expired", headers: {} };
  }
  const refreshed = sessionFromTokenPayload(host, session, res.json);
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
