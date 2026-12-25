// Thin e2e harness: starts the production plugin runtime via the test SDK.
// Node never imports the plugin source; every hook runs inside the Go host's
// moejs runtime (agentfacade-plugin-test) and the plugin's HTTP calls hit a
// local 127.0.0.1 fake upstream.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startPluginTest, startFakeUpstream } from "agentfacade-plugin-test-sdk";

export const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const NOW = 1700000000000;

// 双平台参数表：同一套用例按 kind=workbuddy（中国区）与 kind=workbuddy-ai
// （国际区）各跑一遍；slot 是插件内部端点表键（同时是会话行 region 标签）。
export const PLATFORMS = [
  {
    kind: "workbuddy",
    slot: "cn",
    label: "WorkBuddy（中国区）",
    platformId: "workbuddy-cn",
    defaultBaseUrl: "https://copilot.tencent.com",
    allowedHosts: [
      "copilot.tencent.com",
      "*.copilot.qq.com",
      "*.sso.copilot.tencent.com",
      "*.sso.codebuddy.cn",
      "www.workbuddy.cn",
      "www.codebuddy.cn",
    ],
    baseKey: "WORKBUDDY_CN_BASE",
    accessToken: "wb-cn-access-sample-1",
    refreshToken: "wb-cn-refresh-sample-1",
    loginRefreshToken: "wb-cn-login-refresh-sample",
    domain: "www.workbuddy.cn",
    mainUa: "WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0",
    appVersion: "5.13.2",
    catalogKey: "workbuddy:catalog:cn",
    chatModel: "deepseek-v4.1-flash",
    chatModelMax: 128000,
  },
  {
    kind: "workbuddy-ai",
    slot: "global",
    label: "WorkBuddy（国际区）",
    platformId: "workbuddy-global",
    defaultBaseUrl: "https://www.workbuddy.ai",
    allowedHosts: [
      "copilot.tencent.com",
      "*.copilot.qq.com",
      "*.sso.copilot.tencent.com",
      "*.sso.codebuddy.cn",
      "www.workbuddy.ai",
      "www.codebuddy.ai",
    ],
    baseKey: "WORKBUDDY_GLOBAL_BASE",
    accessToken: "wb-global-access-sample-1",
    refreshToken: "wb-global-refresh-sample-1",
    loginRefreshToken: "wb-global-login-refresh-sample",
    domain: "www.workbuddy.ai",
    mainUa: "WorkBuddy/5.12.5 workbuddy-ai/5.12.5 CLI/2.181.0",
    appVersion: "5.12.5",
    catalogKey: "workbuddy:catalog:global",
    chatModel: "balanced-model",
    chatModelMax: 48000,
  },
];

export const otherPlatform = (p) => PLATFORMS.find((x) => x.slot !== p.slot);

// 平台面 ctx：kind/platform/baseUrl 是新契约下插件区分双平台的判据面。
export function platformCtx(p, accountId) {
  return { accountId, id: accountId, kind: p.kind, platform: p.platformId, baseUrl: p.defaultBaseUrl };
}

// 假上游配置：本平台 baseKey 指向假上游，另一平台指向死地址，串区请求必然失败。
export function platformConfig(p, upstreamUrl) {
  return { [p.baseKey]: upstreamUrl, [otherPlatform(p).baseKey]: "http://127.0.0.1:1" };
}

export { startPluginTest, startFakeUpstream };

// 把 ctx 里的平台面字段翻译成测试宿主的 platform 绑定（对齐生产 callCtxForRow/loginCallCtx）：
// 插件只认 host.platform()，ctx 参数不再承担判槽位职责。
function bindPlatformFromCtx(ctx) {
  if (!ctx || typeof ctx !== "object") return undefined;
  if (!("kind" in ctx) && !("platform" in ctx) && !("platformId" in ctx) && !("baseUrl" in ctx) && !("label" in ctx)) return undefined;
  return {
    platformId: String(ctx.platform ?? ctx.platformId ?? ""),
    kind: String(ctx.kind ?? ""),
    label: String(ctx.label ?? ""),
    baseUrl: String(ctx.baseUrl ?? ""),
    allowedHosts: [],
  };
}

function wrapSession(session) {
  const origCall = session.call.bind(session);
  const origCallMulti = session.callMulti.bind(session);
  const origCallStream = session.callStream.bind(session);
  const withPlatform = (opts, ctx) => {
    if (opts?.platform !== undefined) return opts;
    const platform = bindPlatformFromCtx(ctx);
    return platform ? { ...opts, platform } : opts;
  };
  session.call = (hook, args, opts) => origCall(hook, args, withPlatform(opts, args));
  session.callMulti = (hook, argsArray, opts) => {
    const ctx = argsArray?.find((a) => a && typeof a === "object" && ("kind" in a || "platform" in a || "baseUrl" in a || "label" in a));
    return origCallMulti(hook, argsArray, withPlatform(opts, ctx));
  };
  session.callStream = (req, body, opts) => origCallStream(req, body, withPlatform(opts, req));
  return session;
}

export async function withPlugin(options, fn) {
  const session = wrapSession(await startPluginTest({
    dir: PLUGIN_DIR,
    callTimeoutMs: 15000,
    ...options,
  }));
  try {
    return await fn(session);
  } finally {
    await session.close();
  }
}

export function header(req, name) {
  return req.headers[String(name).toLowerCase()] ?? "";
}

export function logsText(entries) {
  return JSON.stringify(entries);
}

export function parseJsonBody(req) {
  return JSON.parse(req.body);
}

export function queryOf(urlText) {
  return new URL(urlText, "http://127.0.0.1").searchParams;
}

// Build a fabricated three-segment token (JWT-shaped) with the given claims.
// The first segment is plain base64url text so the fabricated sample does not
// look like a real JWT to shape-based privacy scanners.
export function tokenWithClaims(claims) {
  const enc = (value) => Buffer.from(value, "utf8").toString("base64url");
  return `${enc("hdr")}.${enc(JSON.stringify(claims))}.${enc("sig")}`;
}
