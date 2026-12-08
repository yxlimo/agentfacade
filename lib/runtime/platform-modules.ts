// lib/runtime/platform-modules.ts — the composition root: who registers, in what order.
//
// This is the one file that knows the whole list. A platform's capabilities are
// declared once (lib/<vendor>/index.ts) and applied here, one line per platform,
// so that "which platforms are there" is read top to bottom instead of being
// spread over side-effect imports in three other directories.
//
// Nothing here runs while modules evaluate: every application is queued as an
// initializer and runs once, at the first query of the registry it belongs to.
//
// Registering eagerly is what used to blow up. The module graph has cycles
// (vendors reach platform/providers, which reaches the kind gate), so whichever
// module the entry point evaluated first was the one still half-built when this
// file read its exports — a ReferenceError per vendor, in the order of whoever
// imported first. Deferring to first use takes evaluation order out of it.
//
// The registries sort by PLATFORM_ORDER (lib/upstream/platform-plugin.ts), so
// what the panel shows does not depend on which registry a caller asks first
// either.

import { addPlatformPluginInitializer, type PlatformPlugin } from "../upstream/platform-plugin.ts";
import { addKindInitializer } from "../upstream/provider-kinds.ts";
import { addLoginFlowInitializer } from "../account/login-flow.ts";
import { addQuotaPluginInitializer } from "../core/quota-plugin-registry.ts";
import { applyPlugin, type PlatformExtras } from "../upstream/plugin-registries.ts";

import { minimaxPlugin } from "../minimax/index.ts";
import { qoderPlugin } from "../qoder/index.ts";
import { workbuddyPlugin } from "../workbuddy/index.ts";
import { zcodePlugin } from "../zcode/index.ts";
import { qiniuPlugin } from "../qiniu/index.ts";
import { xinghuoPlugin } from "../xinghuo/index.ts";
import { sensenovaPlugin } from "../sensenova/index.ts";
import { internAiPlugin } from "../intern-ai/index.ts";
import { tokenRhythmPlugin } from "../tokenrhythm/index.ts";
import { anthropicPlugin, anthropicPlatformDeclaration } from "../kinds/anthropic.ts";
import { openAiPlugin, openAiPlatformDeclaration } from "../kinds/openai.ts";

// What this file plugs in above a platform: the work that follows a fresh
// session (it reads the router's catalogue cache), and — for the two open
// platforms only — the dialect's forwarding adapter. The four simulated clients
// each carry their own adapter in lib/<vendor>/deliver.ts and register it
// themselves through ctx.forward; see the note on PlatformExtras below.
// 两个开放平台方言的转发住在 router 那一层（lib/router/upstreams/open-platform.ts，
// 与两个方言自己的请求实现同一个文件）：声明在这里，怎么把请求发出去在那里，挂上来
// 是这一行。
import { anthropicPlatformDeliver, openAiPlatformDeliver } from "../router/upstreams/open-platform.ts";

/**
 * Queue one plugin and every capability it declares.
 *
 * The plugin is passed as a thunk and read inside the initializer, never here:
 * reading `minimaxPlugin` at this point is exactly the half-built-module read
 * this file exists to avoid.
 *
 * `inject` is for what still lives above the platform. Only the two open
 * platforms get a forwarding adapter here (`dialectForward`): openai and
 * anthropic are the core's two dialects, not vendor plugins — they have no
 * vendor directory, the request implementation lives with the dialect
 * (lib/router/upstreams/open-platform.ts), and lib/kinds/*.ts is a bare
 * declaration, so the composition root hangs the adapter on for them. That is
 * the end state, not a debt. Vendor plugins must never use this slot: a vendor
 * adapter that does not register itself through ctx.forward is an adapter left
 * behind in the response layer, which is exactly what this refactor cleared.
 * `afterLogin` stays because the post-login work (benefits, the WorkBuddy
 * catalogue refresh) reads the router's cache and the vendor files must not
 * import lib/router (their boundary test forbids it). Everything else the
 * platform registers from its own apply(); the injection goes through the same
 * ctx and the same withdrawable ledger, so status and disposal see no difference.
 */
function register(load: () => PlatformPlugin, inject?: PlatformExtras): void {
  PLUGINS.push({ load, inject });
}

/**
 * The list as declared above, applied once, in that order.
 *
 * One pass, not one queued entry per plugin: the four registries (kinds, login
 * chains, quota plugins, plugins) each initialize on their first query, and a
 * per-plugin entry in all four lists let a nested first query inside one
 * platform's apply() start a second pass at a different position — the applied
 * order then followed whichever registry was touched first, not this list
 * (test/runtime/platform-modules.ts caught it: allKinds() came back
 * workbuddy, zcode, openai, anthropic, qoder, minimax).
 *
 * So every registry's initializer is this one function. Whichever asks first
 * runs the whole list from the top.
 */
const PLUGINS: { load: () => PlatformPlugin; inject?: PlatformExtras }[] = [];
let applied = 0;
let passing = false;
function applyAll(): void {
  // 一次只推进一家，跑完再让位。四张表（kinds、登录链、额度插件、平台插件）各
  // 有一份「第一次查询」的初始化，而 applyPlugin 自己会去登记 kind 与插件行 ——
  // 那是又一次查询，会顺着另一张表的初始化再调回这里。不挡住它，第一家的 kind
  // 会排在所有人之后（实测：allKinds() 变成 workbuddy,…,minimax）。
  if (passing) return;
  passing = true;
  try {
    // 游标，不是布尔：列表中途被查询过也不把后面的钉死；嵌套的那次只是让位，
    // 回来接着走。
    while (applied < PLUGINS.length) {
      const { load, inject } = PLUGINS[applied++];
      applyPlugin(load(), inject);
    }
  } finally {
    passing = false;
  }
}

addPlatformPluginInitializer(applyAll);
addKindInitializer(applyAll);
addLoginFlowInitializer(applyAll);
addQuotaPluginInitializer(applyAll);

/**
 * The check-in sweep that follows a fresh session.
 *
 * Loaded at call time, not here, for two reasons that survive the move of the
 * benefits runner into lib/runtime.
 *
 * The cycle is still there: runtime/benefits.ts imports the kind gate
 * (lib/kinds/index.ts) so that the kinds are known, and the gate imports this
 * file. A static import would hang this file's evaluation off that cycle and
 * put the runner in front of everyone who only wants the registry.
 *
 * And the runner reads its settings while it is evaluated (BENEFITS_INTERVAL_MS
 * → configNumber → getConfig → store()). Evaluating it eagerly here would open
 * the database for every importer of the composition root — including the tests
 * that only want the registry and never set a data directory.
 */
async function runBenefits(): Promise<void> {
  const { benefits } = await import("./benefits.ts");
  await benefits.runOnce();
}

/** The WorkBuddy catalogue, which needs the token the login just made. */
async function refreshWorkBuddyCatalogue(): Promise<void> {
  const { refreshWorkBuddyCatalog } = await import("../router/catalog-routes.ts");
  await refreshWorkBuddyCatalog(true);
}

// One line per platform, in the order the panel shows them. The second argument
// is what this file plugs in: the work that follows a fresh session, and — for
// the two open platforms only — the dialect's forwarding adapter (see
// PlatformExtras above). The four simulated clients register their own adapters.
register(() => minimaxPlugin);
register(() => qoderPlugin, { afterLogin: runBenefits });
register(() => workbuddyPlugin, {
  afterLogin: async () => {
    await refreshWorkBuddyCatalogue();
    await runBenefits();
  },
});
register(() => zcodePlugin);
register(() => qiniuPlugin);
register(() => xinghuoPlugin);
register(() => sensenovaPlugin);
register(() => internAiPlugin);
register(() => tokenRhythmPlugin);
// The two open platforms close the list. They are kinds only — a platform row the
// user adds carries its own address, key and catalog — but they still go through
// `register` like everyone else: one line per platform, and what this file plugs
// in is the dialect's forwarding adapter (see PlatformExtras above). Two dialects,
// two adapters.
register(() => openAiPlugin, { dialectForward: () => openAiPlatformDeliver(openAiPlatformDeclaration) });
register(() => anthropicPlugin, { dialectForward: () => anthropicPlatformDeliver(anthropicPlatformDeclaration) });
