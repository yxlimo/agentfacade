// lib/runtime/platform-modules.ts — the composition root: who registers, in what order.
//
// This is the one file that knows the whole list. A platform's capabilities are
// declared once (lib/<vendor>/index.ts) and registered here, one line per
// platform, so that "which platforms are there" is read top to bottom instead of
// being spread over side-effect imports in three other directories.
//
// Nothing here runs while modules evaluate: every registration is queued as an
// initializer and runs once, at the first query of the registry it belongs to.
//
// Registering eagerly is what used to blow up. The module graph has cycles
// (vendors reach platform/providers, which reaches the kind gate), so whichever
// module the entry point evaluated first was the one still half-built when this
// file read its exports — a ReferenceError per vendor, in the order of whoever
// imported first. Deferring to first use takes evaluation order out of it.
//
// The registries sort by PLATFORM_ORDER (lib/upstream/platform-module.ts), so
// what the panel shows does not depend on which registry a caller asks first
// either.

import { addKindInitializer, registerKind } from "../upstream/provider-kinds.ts";
import { addLoginFlowInitializer, registerLoginFlow } from "../account/login-flow.ts";
import { addQuotaPluginInitializer, registerQuotaPlugin } from "../core/quota-plugin-registry.ts";
import {
  addPlatformModuleInitializer,
  registerPlatformModule,
  type PlatformModule,
} from "../upstream/platform-module.ts";

import { minimaxModule } from "../minimax/index.ts";
import { qoderModule } from "../qoder/index.ts";
import { workbuddyModule } from "../workbuddy/index.ts";
import { zcodeModule } from "../zcode/index.ts";
import { qiniuModule } from "../qiniu/index.ts";
import { xinghuoModule } from "../xinghuo/index.ts";
import { sensenovaModule } from "../sensenova/index.ts";
import { internAiModule } from "../intern-ai/index.ts";
import { tokenRhythmModule } from "../tokenrhythm/index.ts";
import { anthropicModule, anthropicPlatformDeclaration } from "../kinds/anthropic.ts";
import { openAiModule, openAiPlatformDeclaration } from "../kinds/openai.ts";

// What the router plugs into a platform: the forwarding adapters (they need the
// request context) and the work that follows a fresh session. The platform
// modules do not import these — see the note on `attach` below.
import { toMinimax } from "../router/upstreams/minimax.ts";
import { toQoder } from "../router/upstreams/qoder.ts";
import { toWorkBuddy } from "../router/upstreams/workbuddy.ts";
import { toZcode } from "../router/upstreams/zcode.ts";
// 两个开放平台方言的转发住在 router 那一层（lib/router/upstreams/open-platform.ts，
// 与两个方言自己的请求实现同一个文件）：声明在这里，怎么把请求发出去在那里，挂上来
// 是这一行。
import { anthropicPlatformDeliver, openAiPlatformDeliver } from "../router/upstreams/open-platform.ts";
/**
 * Queue one module and every capability it declares.
 *
 * One helper instead of a call per capability: a capability added to the module
 * shape lands here once, and no platform can be registered for its kind while
 * its login chain is forgotten — that is how intern-ai's login went missing.
 *
 * The module is passed as a thunk and read inside the initializers, never here:
 * reading `minimaxModule` at this point is exactly the half-built-module read
 * this file exists to avoid.
 *
 * `attach` is for the capabilities that live above the platform (the forwarding
 * adapters need the router's request context, the post-login catalogue needs the
 * router's cache): the platform declares what it owns, this file plugs in the
 * rest, and the module files stay free of router imports.
 */
type Attach = (module: PlatformModule) => PlatformModule;

function register(load: () => PlatformModule, attach?: Attach): void {
  const module = (): PlatformModule => (attach ? attach(load()) : load());
  addPlatformModuleInitializer(() => registerPlatformModule(module()));
  addKindInitializer(() => {
    const kind = module().kind;
    if (kind) registerKind(kind);
  });
  addLoginFlowInitializer(() => {
    const loginFlow = module().loginFlow;
    if (loginFlow) registerLoginFlow(loginFlow.kind, loginFlow.flow);
  });
  addQuotaPluginInitializer(() => {
    const quotaPlugin = module().quotaPlugin;
    if (quotaPlugin) registerQuotaPlugin(quotaPlugin);
  });
}

/**
 * What this file plugs into a platform module: the pieces that live above it.
 *
 * Both are read when they are used, not here. This file is on the module graph's
 * cycle path, and reaching into a router module while it is half-built is the
 * same ReferenceError the lazy registration above exists to avoid.
 */
function attach(extra: {
  deliver?: () => PlatformModule["deliver"];
  afterLogin?: () => Promise<void> | void;
}): Attach {
  return (module) => ({
    ...module,
    get deliver() {
      return extra.deliver?.();
    },
    ...(module.ensureSession
      ? { ensureSession: { ...module.ensureSession, afterLogin: extra.afterLogin } }
      : {}),
  });
}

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
// is what the router plugs in: the forwarding adapter of each simulated client,
// and the work that follows a fresh session.
register(() => minimaxModule, attach({ deliver: () => toMinimax }));
register(() => qoderModule, attach({ deliver: () => toQoder, afterLogin: runBenefits }));
register(
  () => workbuddyModule,
  attach({
    deliver: () => toWorkBuddy,
    afterLogin: async () => {
      await refreshWorkBuddyCatalogue();
      await runBenefits();
    },
  }),
);
register(() => zcodeModule, attach({ deliver: () => toZcode }));
register(() => qiniuModule);
register(() => xinghuoModule);
register(() => sensenovaModule);
register(() => internAiModule);
register(() => tokenRhythmModule);
// The two open platforms close the list. They are kinds only — a platform row the
// user adds carries its own address, key and catalog — but they still go through
// `register` like everyone else: one line per platform, and what the router plugs
// in is the same slot as for the simulated clients. Two dialects, two adapters.
register(
  () => openAiModule,
  attach({ deliver: () => openAiPlatformDeliver(openAiPlatformDeclaration) }),
);
register(
  () => anthropicModule,
  attach({ deliver: () => anthropicPlatformDeliver(anthropicPlatformDeclaration) }),
);
