// lib/upstream/platform-module.ts — what one platform can do, as a declaration.
//
// A platform's capabilities used to be registered from places that did not know
// about each other: side-effect imports in lib/kinds/index.ts, another list in
// lib/admin/login/sessions.ts, a third in lib/core/quota-plugins.ts. Adding a
// platform meant editing several lists, and deleting one line from one of them
// broke a platform silently — intern-ai's login chain went missing that way.
//
// Now each platform exports one PlatformModule and the composition root
// (lib/runtime/platform-modules.ts) registers it, in one order that is readable
// top to bottom.
//
// This file is a leaf: no domain imports, only `import type` from the registries
// it names, so whoever imports it during evaluation cannot drag the app graph in.
// Reading the table is importing this file; making registration happen is
// importing the composition root.

import type { ProviderKind } from "./provider-kinds.ts";
import type { LoginFlow } from "../account/login-flow.ts";
import type { QuotaPlugin } from "../core/quota-plugin-registry.ts";

/**
 * One login chain together with the kind it answers for.
 *
 * The kind string travels with the flow because registerLoginFlow() is keyed by
 * it and the panel asks by kind: a provider row says which kind it is, and the
 * kind says how to log in.
 */
export interface PlatformLoginFlow {
  kind: string;
  flow: LoginFlow<any>;
}

/**
 * What one platform brings.
 *
 * Everything but `id` is optional: a platform declares only what it has, and a
 * platform with nothing registered yet (xinghuo) still gets a module. Further
 * capabilities (deliver, probeCredential, refresh, refreshQuota, catalog,
 * periodicJobs) land here as more optional fields, so a platform can grow
 * without this registry changing shape.
 */
export interface PlatformModule {
  /** The vendor id this module speaks for: minimax, qoder, sensenova, … */
  readonly id: string;
  readonly kind?: ProviderKind;
  readonly loginFlow?: PlatformLoginFlow;
  readonly quotaPlugin?: QuotaPlugin;
}

/** The capability slots a module can be asked for, today. */
export type PlatformCapability = "kind" | "loginFlow" | "quotaPlugin";

/**
 * The order the registries hand back, which is the order the panel shows.
 *
 * It lives here, as data, because registration order stopped deciding it: the
 * registries initialize on their first query (the module graph has cycles, so
 * registering while modules evaluate reads a neighbour's constants before they
 * exist), and the two open-platform kinds arrive through factories rather than
 * through a platform module. Without this table the list would depend on which
 * registry a caller happened to ask first.
 */
export const PLATFORM_ORDER: readonly string[] = ["minimax", "qoder", "workbuddy", "zcode", "openai", "anthropic"];

/** Where an id sits in PLATFORM_ORDER; ids nobody listed sort after the listed ones. */
export function platformOrderIndex(id: string): number {
  const index = PLATFORM_ORDER.indexOf(id);
  return index === -1 ? PLATFORM_ORDER.length : index;
}

const MODULES: PlatformModule[] = [];
const BY_ID = new Map<string, PlatformModule>();

// Registration is deferred to the first question, not done while modules
// evaluate: the graph has cycles, so a registration that runs during evaluation
// reads whichever neighbour is half-built (that used to be a ReferenceError).
const initializers: (() => void)[] = [];
let initialized = false;

/**
 * Queue one registration for the first query, or run it now if that already
 * happened.
 */
export function addPlatformModuleInitializer(fn: () => void): void {
  if (initialized) {
    fn();
    return;
  }
  initializers.push(fn);
}

function ensureModules(): void {
  if (initialized) return;
  // Set before running anything: an initializer that registers again must not
  // start a second pass over the list.
  initialized = true;
  for (const fn of initializers) fn();
}

/**
 * Register one platform module.
 *
 * Registering the same id twice throws: that is a code mistake, not a runtime
 * condition. Two modules under one id leave "which one is the platform" without
 * an answer, and the second one would silently win.
 */
export function registerPlatformModule(module: PlatformModule): PlatformModule {
  // 同 registerKind：手工登记先让组合根登记完。
  ensureModules();
  if (BY_ID.has(module.id)) throw new Error(`平台模块 ${module.id} 登记了两次`);
  BY_ID.set(module.id, module);
  MODULES.push(module);
  return module;
}

/** One platform module; null when nothing registered under that id. */
export function platformModuleOf(id: string): PlatformModule | null {
  ensureModules();
  return BY_ID.get(id) ?? null;
}

/** Every registered module, in PLATFORM_ORDER. */
export function platformModules(): PlatformModule[] {
  ensureModules();
  return [...MODULES].sort((a, b) => platformOrderIndex(a.id) - platformOrderIndex(b.id));
}

/**
 * The modules that declare a capability.
 *
 * The filter reads the capability that was named rather than a separate list:
 * "who can log in" is answered by the declarations themselves, so a module is
 * added or removed in one place.
 */
export function platformModulesWith(capability: PlatformCapability): PlatformModule[] {
  ensureModules();
  return platformModules().filter((module) => module[capability] !== undefined);
}
