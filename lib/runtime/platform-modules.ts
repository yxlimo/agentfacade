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
import { anthropicKind } from "../kinds/anthropic.ts";
import { registerOpenAiKind } from "../kinds/openai.ts";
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
 */
function register(load: () => PlatformModule): void {
  addPlatformModuleInitializer(() => registerPlatformModule(load()));
  addKindInitializer(() => {
    const kind = load().kind;
    if (kind) registerKind(kind);
  });
  addLoginFlowInitializer(() => {
    const loginFlow = load().loginFlow;
    if (loginFlow) registerLoginFlow(loginFlow.kind, loginFlow.flow);
  });
  addQuotaPluginInitializer(() => {
    const quotaPlugin = load().quotaPlugin;
    if (quotaPlugin) registerQuotaPlugin(quotaPlugin);
  });
}

register(() => minimaxModule);
register(() => qoderModule);
register(() => workbuddyModule);
register(() => zcodeModule);
register(() => qiniuModule);
register(() => xinghuoModule);
register(() => sensenovaModule);
register(() => internAiModule);
register(() => tokenRhythmModule);

// The two open-platform kinds close the list, and they are kinds only: a
// platform row the user adds carries its own address, key and catalog, so the
// code contributes no login chain and no platform module. openai's kind is built
// by a factory that registers it on the way out (registerCompatiblePlatform), so
// it is called here.
addKindInitializer(() => registerOpenAiKind());
addKindInitializer(() => registerKind(anthropicKind));
