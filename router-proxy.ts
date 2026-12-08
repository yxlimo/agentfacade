// router-proxy.ts — the single entry point in front of every upstream.
//
// One port, two dialects:
//
//   POST /v1/messages         Anthropic dialect
//   POST /v1/chat/completions  OpenAI dialect
//   GET  /v1/models            the published model catalog
//   GET  /health
//
// `GET /v1/models` answers in the OpenAI shape by default — that is what most
// clients ask for. `?dialect=anthropic` switches it to the Anthropic shape,
// `?dialect=openai` says the same as the default. Without a query the headers
// decide: an Anthropic client (`anthropic-version` / `anthropic-beta`, or an
// `x-api-key` with no `authorization`) gets the Anthropic shape, everybody else
// the OpenAI one. An unknown `?dialect=` is a 400, never a silent fallback.
//
// The root route serves the models the panel published: the database decides
// which models exist and which upstream serves them. A request that names an
// upstream in the path (`/qoder-cn/v1/messages`) goes to that upstream with
// the real model name.
//
// Each dialect is cheapest on the upstream that speaks it natively:
//   OpenAI  → Qoder    the Qoder gateway is an OpenAI endpoint, so it passes through
//   OpenAI  → MiniMax  converted to Anthropic on the way out
//   Anthropic → Qoder  converted to Anthropic on the way in
//   Anthropic → MiniMax passes through

// Registration comes first: this registers every platform module (kinds, login
// chains, quota plugins) before anything below reads the registries.
import "./lib/runtime/platform-modules.ts";
import { log } from "./lib/core/log.ts";
import { configNumber, configString, logConfig } from "./lib/system/config.ts";
import { deleteSecret, listSecrets } from "./lib/store/index.ts";
import { requireApiKey } from "./lib/system/api-keys.ts";
import { PLATFORMS, platformPolicy } from "./lib/platform/platforms.ts";
import { accountsOfPlatform } from "./lib/platform/providers.ts";
import { adminToken } from "./lib/admin/token.ts";
import { CONNECT_PREFIX, hasWebDist } from "./lib/runtime/console.ts";
import { initWorkBuddyCatalog } from "./lib/workbuddy/catalog-store.ts";
import { pruneUsage } from "./lib/store/usage.ts";
import { app } from "./lib/router/app.ts";
import { modelsOfPlatform } from "./lib/router/catalog-routes.ts";
import { startUpstreams } from "./lib/router/bootstrap.ts";
import { assertLoginFlows } from "./lib/account/login-flow.ts";
import { installFetchDispatcher } from "./lib/core/fetch-dispatcher.ts";

const PORT = configNumber("ROUTER_PORT", 6450);
const HOST = configString("ROUTER_HOST", "0.0.0.0");

const PING_MS = configNumber("MINIMAX_PING_MS", 15000);

// The layer below our own stream gates. It has to be looser than they are,
// otherwise it ends a quiet upstream first and the client sees Node's
// `terminated` instead of our sentence. The timeouts are derived from the
// same ceiling the gates use (lib/upstream/forward/stream-limits.ts).
//
// One call, here, before anything can make a request: the dispatcher is
// global, and installing it twice would leave two agents fighting over the
// same connections.
installFetchDispatcher();

// `node router-proxy.ts --clear <id>` forgets one credential, so that the next
// start logs in again. It runs before anything else, so it touches nothing but
// the database.
const clearAt = process.argv.indexOf("--clear");
if (clearAt >= 0) {
  const id = process.argv[clearAt + 1] ?? "";
  if (!id) {
    log.error("usage: node router-proxy.ts --clear <credential-id>");
    log.error("the credentials in the database:");
    for (const row of listSecrets()) log.error(`  ${row.id}  (${row.kind})`);
    process.exit(1);
  }
  deleteSecret(id);
  log.info(`cleared ${id}`);
  process.exit(0);
}

// WorkBuddy 的模型目录住在数据库里（lib/workbuddy/catalog-store.ts）：那是
// 上游最后一次发布的目录，重启以后还在。启动时把它读进内存 —— 注册表与
// 路由读的是内存里那一份，所以这一步要在第一个请求之前做完。库里没有的
// 时候，留着写死的那份引导值，等第一次抓取换掉它。
initWorkBuddyCatalog();

// 所有平台模块都加载完了的那一刻。新接一个平台只在
// lib/runtime/platform-modules.ts 里写一个模块、忘了登录链（或声明「没有」），
// 这里当场报出来，而不是等人在面板上点「登录」才收到一句 400。
assertLoginFlows();

const server = app.listen(PORT, HOST, () => {
  const base = `http://${HOST === "0.0.0.0" ? "127.0.0.1" : HOST}:${PORT}`;
  // The panel's token: generated once, kept in the data directory. The
  // operator reads it from the file and hands it to the panel.
  adminToken();
  // The usage log grows one row per request, so old rows go. Ninety days is
  // enough for "today" and the monthly view.
  const pruned = pruneUsage(configNumber("USAGE_RETENTION_DAYS", 30));
  if (pruned > 0) log.info(`  [USAGE] 丢掉了 ${pruned} 条超过 90 天的用量记录`);
  log.info("");
  log.info(`  router listening on ${base}`);
  log.info(`    Anthropic  ${base}/v1/messages`);
  log.info(`    OpenAI     ${base}/v1/chat/completions`);
  log.info(`    Models     ${base}/v1/models`);
  log.info(`    Health     ${base}/health`);
  log.info(`    Panel      ${base}/admin${hasWebDist() ? "" : " (还没有构建产物)"}`);
  log.info(`    Admin API  ${base}${CONNECT_PREFIX}/<Method>  (Bearer 令牌)`);
  log.info("");
  // 每个平台一行：开着的账号数、策略、服务多少个模型。没有账号的平台也列
  // 出来 —— 新装好的服务一个账号都没有，这是要看出来的常态，不是错误。
  log.info(`  platforms:`);
  for (const template of PLATFORMS) {
    const accounts = accountsOfPlatform(template.id);
    const on = accounts.filter((row) => row.enabled).length;
    const models = modelsOfPlatform(template.id).length;
    const state = on ? `${on}/${accounts.length} accounts, ${models} models` : `off (${accounts.length} accounts)`;
    log.info(`    ${template.id.padEnd(13)} ${state}  policy=${platformPolicy(template.id)}`);
  }
  log.info(`  auth: ${requireApiKey() ? "api key required" : "public"}`);
  log.info("");

  // Where the settings came from: the database first, then the environment,
  // then the defaults in the code. A setting that is not the default is
  // printed, so a change in the database is visible in the log.
  logConfig();
  log.info("");

  startUpstreams();
  void PING_MS;
});

/**
 * Keep the idle connections longer than the clients do.
 *
 * Node closes an idle connection after five seconds, and the clients (Node's
 * own fetch, and everything built on it) keep theirs for up to six. A request
 * that arrives in that gap is written to a socket the server has just closed,
 * and the client sees "other side closed" instead of an answer.
 *
 * Thirty seconds is above the clients' six and below the headers timeout.
 */
server.keepAliveTimeout = 30_000;

/**
 * Stop taking new work, let the running requests finish.
 *
 * A deployment replaces the container. Without this the requests that are in
 * flight when the container is stopped die with it -- the client sees a
 * dropped connection half-way through an answer. So: stop listening, wait for
 * what is running, and only then leave.
 */
let shuttingDown = false;
const DRAIN_MS = 20_000;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info(`  [SHUTDOWN] ${signal}: 不再接新请求，等手上的活干完（最多 ${DRAIN_MS / 1000} 秒）`);
    server.close(() => {
      log.info("  [SHUTDOWN] 手上的活干完了");
      process.exit(0);
    });
    // A request that hangs (an upstream that never answers) must not keep the
    // container alive forever.
    setTimeout(() => {
      log.info("  [SHUTDOWN] 等太久了，走了");
      process.exit(0);
    }, DRAIN_MS).unref?.();
  });
}
